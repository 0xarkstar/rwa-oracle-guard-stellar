use crate::{sources, *};
use soroban_sdk::token::StellarAssetClient;

const DAY: u64 = WINDOW;
const BPS: i128 = 10_000;

// floor(a*b/d) for nonnegative inputs. Split both factors so an intermediate
// product cannot overflow when the result fits (d <= SCALE).
pub(crate) fn scaled(a: i128, b: i128, d: i128) -> Option<i128> {
    (a / d)
        .checked_mul(b)?
        .checked_add((a % d).checked_mul(b / d)?)?
        .checked_add((a % d) * (b % d) / d)
}

fn band(base: i128, bps: u32) -> i128 {
    scaled(base, bps.into(), BPS).unwrap_or(i128::MAX)
}

pub(crate) fn deviates(value: i128, base: i128, bps: u32) -> bool {
    (value - base).abs() > band(base, bps)
}

impl AcceptedNav {
    pub(crate) fn converted(self, rate: i128) -> Option<Self> {
        let low = scaled(self.low, rate, SCALE)?;
        (low > 0).then_some(Self {
            low,
            high: scaled(self.high, rate, SCALE)?,
            price: scaled(self.price, rate, SCALE)?,
            timestamp: self.timestamp,
        })
    }

    // The highest vote sets the floor and the lowest sets the ceiling.
    fn bounds(self, bps: u32) -> (i128, i128) {
        (
            self.high - band(self.high, bps),
            self.low.saturating_add(band(self.low, bps)),
        )
    }
}

pub(crate) fn jumped(nav: &PriceData, prev: &PriceData, cfg: &NavConfig) -> bool {
    let elapsed = i128::from(nav.timestamp - prev.timestamp);
    let allowance = i128::from(cfg.expected_daily_accrual_bps) * elapsed
        + i128::from(cfg.jump_tolerance_bps) * i128::from(DAY);
    (nav.price - prev.price).abs()
        > scaled(prev.price, allowance, BPS * i128::from(DAY)).unwrap_or(i128::MAX)
}

pub(crate) fn is_open(schedule: &Schedule, now: u64) -> bool {
    // 1970-01-01 was a Thursday. Monday is bit zero.
    let weekday = (now / DAY + 3) % 7;
    let minute = ((now % DAY) / 60) as u32;
    if schedule.always_open {
        return true;
    }
    let open = schedule.open_minute;
    let close = schedule.close_minute;
    if open > close && minute < close {
        // The session began on the previous UTC weekday.
        return schedule.weekday_mask & (1 << ((weekday + 6) % 7)) != 0;
    }
    schedule.weekday_mask & (1 << weekday) != 0
        && minute >= open
        && (open > close || minute < close)
}

pub(crate) fn evaluate(env: &Env, cfg: &AssetConfig, input: &Inputs, persist: bool) -> GuardReport {
    let now = env.ledger().timestamp();
    let limits = &cfg.thresholds;
    let prices = sources::fresh(env, &cfg.sources, now);
    let median = sources::median(&prices);
    let mut reasons = 0;
    let mut halt = false;
    if prices.is_empty() {
        reasons |= NO_SOURCES;
        halt = true;
    } else if prices.len() < limits.min_sources {
        reasons |= SOURCES_LOW;
    }

    let mut nav_usd = None;
    let mut fx_prices = Vec::new(env);
    if let Some(config) = &cfg.nav {
        if let Some(nav) = &input.nav {
            nav_usd = Some(*nav);
            if now - nav.timestamp > config.max_age_secs {
                reasons |= NAV_STALE;
            }
            if input.pending {
                reasons |= NAV_JUMP;
            }
        } else {
            reasons |= NAV_STALE;
        }
        if input.disagree {
            reasons |= NAV_DISAGREE;
        }
        if config.quote == Quote::Fx {
            fx_prices = sources::fresh(env, &cfg.fx, now);
            let fx = sources::median(&fx_prices);
            nav_usd = nav_usd.zip(fx).and_then(|(nav, rate)| nav.converted(rate));
            if fx.is_none() || (input.nav.is_some() && nav_usd.is_none()) {
                reasons |= FX_STALE;
            }
        }
    }
    let caution = nav_usd.map(|nav| nav.bounds(limits.nav_dev_caution_bps));
    if let Some(mid) = median {
        if prices
            .iter()
            .any(|p| deviates(p, mid, limits.max_dispersion_bps))
        {
            reasons |= DISPERSION;
        }
        if let Some((floor, ceiling)) = caution {
            if mid < floor || mid > ceiling {
                reasons |= NAV_DEVIATION;
                let (min, max) = nav_usd.unwrap().bounds(limits.nav_dev_halt_bps);
                halt |= floor > ceiling || mid < min || mid > max;
            }
        }
        if let Some(last) = input.last_open_normal {
            if !is_open(&cfg.schedule, now) && deviates(mid, last, limits.closed_move_bps) {
                reasons |= CLOSED_MARKET_MOVE;
            }
        }
    }

    if cfg.min_attesters > 0 {
        if let Some(snapshot) = &input.snapshot {
            if now - snapshot.ts > limits.snapshot_max_age_secs {
                reasons |= SNAPSHOT_STALE;
            }
            if snapshot.volume_24h_usd < limits.min_volume_24h_usd
                || snapshot.trades_24h < limits.min_trades_24h
            {
                reasons |= THIN_MARKET;
            }
        } else {
            reasons |= SNAPSHOT_STALE;
        }
    }

    match input.issuer {
        IssuerFlag::Frozen => reasons |= ISSUER_FREEZE,
        IssuerFlag::RedemptionsPaused => reasons |= REDEMPTIONS_PAUSED,
        IssuerFlag::None => {}
    }
    if let Some(token) = &cfg.token {
        let sac = StellarAssetClient::new(env, token);
        if !is_contract(token)
            || cfg
                .watch_holders
                .iter()
                .any(|holder| !matches!(sac.try_authorized(&holder), Ok(Ok(true))))
        {
            reasons |= ISSUER_FREEZE;
        }
    }
    if input.challenged {
        reasons |= CHALLENGED;
    }
    if input.halted {
        reasons |= ADMIN_HALT;
    }
    halt |= reasons & (ISSUER_FREEZE | REDEMPTIONS_PAUSED | ADMIN_HALT) != 0;
    let fallback = input
        .last_normal
        .as_ref()
        .filter(|p| now - p.timestamp <= limits.max_fallback_age_secs);
    halt |= reasons != 0 && (nav_usd.is_none() || reasons & NAV_STALE != 0) && fallback.is_none();
    let (state, price) = if halt {
        if input.last_usable.is_some() {
            reasons |= FALLBACK_PRICE;
        }
        (State::Halt, input.last_usable.unwrap_or(0))
    } else if reasons != 0 {
        let mid = median.unwrap();
        let price = if let Some((floor, ceiling)) = caution {
            mid.clamp(floor, ceiling)
        } else {
            reasons |= FALLBACK_PRICE;
            fallback.unwrap().price
        };
        (State::Caution, price)
    } else {
        (State::Normal, median.unwrap())
    };
    let mut report = GuardReport {
        state,
        reasons,
        price,
        nav_usd: nav_usd.map(|nav| nav.price),
        median,
        sources_fresh: prices.len(),
        sources_total: cfg.sources.len(),
        timestamp: round_start(now),
    };
    transition::check(env, cfg, input, &mut report, persist, &prices, &fx_prices);
    report
}
