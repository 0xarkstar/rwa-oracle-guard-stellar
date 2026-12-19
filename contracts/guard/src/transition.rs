use super::*;

#[contracttype]
#[derive(Clone)]
struct Transition {
    original: AssetConfig,
    anchor: i128,
    tolerance: u32,
    since: Option<u64>,
    last: u64,
}

fn replaced(old: &AssetConfig, new: &AssetConfig) -> bool {
    old.sources != new.sources
        || old.fx != new.fx
        || old.nav.as_ref().map(|n| n.quote) != new.nav.as_ref().map(|n| n.quote)
}

pub(super) fn configure(
    env: &Env,
    asset: &Asset,
    old: AssetConfig,
    new: &AssetConfig,
) -> Option<bool> {
    let store = env.storage().persistent();
    let key = Key::Transition(asset.clone());
    let pending = store.get::<_, Transition>(&key);
    if let Some(t) = &pending {
        // A partial rollback must not release a replacement or another loose limit.
        if !replaced(&t.original, new) && !governance::loosened(&t.original, new) {
            store.remove(&key);
            return Some(false);
        }
    }
    let restart = replaced(&old, new)
        || governance::loosened(&old, new)
        || (pending.is_some() && governance::loosened(new, &old));
    if !restart {
        return None;
    }
    // Reconfiguring again cannot rebase onto the quarantined feeds.
    let tolerance = old
        .thresholds
        .nav_dev_caution_bps
        .min(new.thresholds.nav_dev_caution_bps);
    let mut t = pending.unwrap_or_else(|| Transition {
        original: old,
        anchor: store
            .get::<_, PriceData>(&Key::LastNormal(asset.clone()))
            .map(|p| p.price)
            .or_else(|| {
                store
                    .get::<_, GuardReport>(&Key::Latest(asset.clone()))
                    .and_then(|r| r.nav_usd.or(r.median))
            })
            .unwrap_or_else(|| panic_with_error!(env, Error::NoRound)),
        tolerance,
        since: None,
        last: 0,
    });
    // The stricter band of every configuration seen during the quarantine.
    t.tolerance = t.tolerance.min(tolerance);
    t.since = None;
    store.set(&key, &t);
    Some(true)
}

pub(super) fn check(
    env: &Env,
    cfg: &AssetConfig,
    input: &Inputs,
    r: &mut GuardReport,
    persist: bool,
    prices: &Vec<i128>,
    fx: &Vec<i128>,
) {
    let store = env.storage().persistent();
    let key = Key::Transition(input.asset.clone());
    let Some(mut t) = store.get::<_, Transition>(&key) else {
        return;
    };
    let now = env.ledger().timestamp();
    let swap = replaced(&t.original, cfg);
    let near = |value| !evaluate::deviates(value, t.anchor, t.tolerance);
    let agrees_nav = |nav: AcceptedNav| {
        if swap {
            near(nav.low) && near(nav.high)
        } else {
            let bps = cfg.thresholds.nav_dev_caution_bps;
            r.median.is_some_and(|mid| {
                !evaluate::deviates(mid, nav.low, bps) && !evaluate::deviates(mid, nav.high, bps)
            })
        }
    };
    let agrees = r.sources_fresh == r.sources_total
        && (!swap || prices.iter().all(near))
        && cfg.nav.as_ref().is_none_or(|config| {
            input.nav.is_some_and(|nav| match config.quote {
                Quote::Usd => agrees_nav(nav),
                Quote::Fx => {
                    fx.len() == cfg.fx.len()
                        && fx
                            .iter()
                            .all(|rate| nav.converted(rate).is_some_and(agrees_nav))
                }
            })
        })
        && r.reasons
            & (NO_SOURCES
                | NAV_STALE
                | FX_STALE
                | NAV_JUMP
                | NAV_DISAGREE
                | DISPERSION
                | NAV_DEVIATION
                | SOURCES_LOW)
            == 0;
    if !agrees || now - t.last > u64::from(RESOLUTION) {
        t.since = None;
    }
    if agrees && now - *t.since.get_or_insert(now) >= WINDOW {
        if persist {
            store.remove(&key);
        }
        return;
    }
    if persist {
        t.last = now;
        store.set(&key, &t);
    }
    r.reasons |= SOURCE_CHANGE;
    if r.state == State::Halt {
        return;
    }
    if let Some(p) = input
        .last_normal
        .as_ref()
        .filter(|p| now - p.timestamp <= cfg.thresholds.max_fallback_age_secs)
    {
        r.state = State::Caution;
        r.price = p.price;
        r.reasons |= FALLBACK_PRICE;
    } else {
        r.state = State::Halt;
        r.price = input.last_usable.unwrap_or(0);
        if r.price > 0 {
            r.reasons |= FALLBACK_PRICE;
        }
    }
}
