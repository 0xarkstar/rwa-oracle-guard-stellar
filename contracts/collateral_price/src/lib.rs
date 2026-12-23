#![no_std]
//! A SEP-40 price for tokens that a pool takes only as collateral. While market and published
//! value disagree it answers the lower of the two where the guard answers nothing.
//! After a fall it answers only while every price it has seen in a window agrees.

mod low;
#[cfg(test)]
mod test;
mod wire;

pub use low::Low;
pub use wire::{Asset, PriceData};
use wire::{
    GuardClient, GuardReport, State, CHALLENGED, CLOSED_MARKET_MOVE, DISPERSION, FALLBACK_PRICE,
    NAV_DEVIATION, NAV_DISAGREE, NAV_JUMP, NO_SOURCES, SNAPSHOT_STALE, SOURCES_LOW, THIN_MARKET,
};

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, Env, Vec,
};

const DECIMALS: u32 = 14;
const RESOLUTION: u32 = 300;
const BPS: i128 = 10_000;
/// Two of the guard's buckets. For a token that is not listed an older round is not served.
const MAX_AGE: u64 = 2 * RESOLUTION as u64;
const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_TARGET: u32 = 60 * 17_280;

/// FALLBACK_PRICE only says that the report carries an old price, which is never read here.
const DISAGREE: u32 = NAV_DEVIATION | FALLBACK_PRICE;
/// Doubts about a market that is not used when it is above the value. Doubts about the value
/// itself, or feeds that differ on where the market is, still stop the price.
const ABOVE: u32 = DISAGREE | CHALLENGED | THIN_MARKET | SNAPSHOT_STALE | CLOSED_MARKET_MOVE;
/// A low price liquidates people, so the guard may doubt only the value. A challenge does not
/// count, or a borrower could buy time with a bond.
const BELOW: u32 = DISAGREE | CHALLENGED | NAV_JUMP | NAV_DISAGREE;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    InvalidConfig = 1,
    /// Only listed tokens are observed.
    NotCollateral = 2,
}

#[contracttype]
#[derive(Clone)]
struct Config {
    guard: Address,
    collateral: Vec<Asset>,
    wait_secs: u64,
    window_secs: u64,
    max_gap_secs: u64,
    max_drop_bps: u32,
}

#[contracttype]
enum Key {
    Config,
    Low(Asset),
}

/// What the guard and a value that waits in it say at one moment.
struct Reading {
    /// The lowest of market, value and waiting value. None if only the value is known.
    lower: Option<i128>,
    /// The guard's price, or the value while the market is above it.
    served: Option<i128>,
    /// The market fell, or a waiting value is below the price that would be served.
    low: bool,
    written_down: bool,
    /// As many feeds as the guard asks for are fresh, and they agree.
    sure: bool,
    /// Also nothing else casts doubt on the market.
    clear: bool,
    value: i128,
    usable: i128,
}

fn read(guard: &GuardClient, asset: &Asset, r: &GuardReport) -> Reading {
    let waiting = if r.reasons & NAV_JUMP != 0 {
        guard.pending_nav(asset).map(|p| p.price)
    } else {
        None
    };
    let (value, market) = (r.nav_usd, r.median);
    let sure = r.reasons & (NO_SOURCES | SOURCES_LOW | DISPERSION) == 0;
    let differ = r.state == State::Halt && r.reasons & NAV_DEVIATION != 0;
    let served = if r.state != State::Halt {
        Some(r.price)
    } else if differ && market >= value && r.reasons & !ABOVE == 0 {
        value
    } else {
        None
    };
    let written_down = waiting
        .zip(served.or(value))
        .is_some_and(|(waiting, price)| waiting < price);
    Reading {
        lower: [market, waiting]
            .into_iter()
            .flatten()
            .min()
            .map(|price| value.map_or(price, |value| price.min(value))),
        served: served.filter(|_| !written_down),
        low: written_down || (differ && market < value),
        written_down,
        sure,
        clear: sure && r.reasons & !BELOW == 0,
        value: value.unwrap_or(0),
        usable: r.price,
    }
}

fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}

impl Config {
    fn guard<'a>(&self, env: &'a Env) -> GuardClient<'a> {
        GuardClient::new(env, &self.guard)
    }

    /// The prices in the guard's history that a running memory may have missed.
    fn rounds(&self, env: &Env, asset: &Asset, low: &Option<Low>) -> Vec<PriceData> {
        let records = self.window_secs / u64::from(RESOLUTION) + 2;
        low.as_ref()
            .and_then(|_| self.guard(env).prices(asset, &(records as u32)))
            .unwrap_or_else(|| Vec::new(env))
    }
}

#[contract]
pub struct CollateralPrice;

#[contractimpl]
impl CollateralPrice {
    /// There is no admin: these settings are final. The pool must not lend out a listed token,
    /// because the lower price of a debt is the unsafe one.
    pub fn __constructor(
        env: Env,
        guard: Address,
        collateral: Vec<Asset>,
        wait_secs: u64,
        window_secs: u64,
        max_gap_secs: u64,
        max_drop_bps: u32,
    ) {
        let resolution = u64::from(RESOLUTION);
        let client = GuardClient::new(&env, &guard);
        if collateral.is_empty()
            || !(2 * resolution..=12 * resolution).contains(&max_gap_secs)
            || !(max_gap_secs + 1..=7_200).contains(&window_secs)
            || !(window_secs.max(4 * max_gap_secs)..=86_400).contains(&wait_secs)
            || i128::from(max_drop_bps) >= BPS
            || client.decimals() != DECIMALS
            || client.resolution() != RESOLUTION
        {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        let store = env.storage().instance();
        store.set(
            &Key::Config,
            &Config {
                guard,
                collateral,
                wait_secs,
                window_secs,
                max_gap_secs,
                max_drop_bps,
            },
        );
        store.extend_ttl(TTL_THRESHOLD, TTL_TARGET);
    }

    /// Anyone may call this, and a keeper should every 300 seconds: the memory of a fall only
    /// knows what was observed. It also stores a new round in the guard.
    pub fn observe(env: Env, asset: Asset) -> Option<Low> {
        let cfg = config(&env);
        if !cfg.collateral.contains(&asset) {
            panic_with_error!(&env, Error::NotCollateral);
        }
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_TARGET);
        let guard = cfg.guard(&env);
        let old = low::load(&env, &asset);
        // Before the refresh, which can replace a round of the same bucket.
        let rounds = cfg.rounds(&env, &asset, &old);
        let reading = read(&guard, &asset, &guard.refresh(&asset));
        let low = low::next(&env, &cfg, old, rounds, &reading);
        low::save(&env, &asset, &low);
        low
    }

    /// The memory of a fall, None if there is none.
    pub fn low(env: Env, asset: Asset) -> Option<Low> {
        low::load(&env, &asset)
    }

    /// The guard's view of this moment. A stored round could be from before a fall. Anyone could
    /// refresh the guard in this transaction, so the live view gives a caller nothing new.
    /// A token that is not listed gets the guard's own answer.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let cfg = config(&env);
        let guard = cfg.guard(&env);
        let listed = cfg.collateral.contains(&asset);
        if !listed {
            let stored = guard.try_status(&asset).ok()?.ok()?;
            if stored.state != State::Halt && env.ledger().timestamp() - stored.timestamp <= MAX_AGE
            {
                return Some(PriceData {
                    price: stored.price,
                    timestamp: stored.timestamp,
                });
            }
        }
        let report = guard.try_evaluate(&asset).ok()?.ok()?;
        let price = if listed {
            let old = low::load(&env, &asset);
            let rounds = cfg.rounds(&env, &asset, &old);
            let reading = read(&guard, &asset, &report);
            match low::next(&env, &cfg, old, rounds, &reading) {
                Some(low) => low.answer(&env, &cfg, &reading)?,
                None => reading.served?,
            }
        } else {
            (report.state != State::Halt).then_some(report.price)?
        };
        Some(PriceData {
            price,
            timestamp: report.timestamp,
        })
    }

    pub fn base(env: Env) -> Asset {
        config(&env).guard(&env).base()
    }

    pub fn assets(env: Env) -> Vec<Asset> {
        config(&env).guard(&env).assets()
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    pub fn resolution(_env: Env) -> u32 {
        RESOLUTION
    }

    /// The guard's own round. Halted rounds have no price, whatever `lastprice` answered then.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        config(&env).guard(&env).price(&asset, &timestamp)
    }

    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        config(&env).guard(&env).prices(&asset, &records)
    }
}
