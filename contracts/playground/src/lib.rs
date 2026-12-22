#![no_std]
//! One call that shows what three oracles serve while two mock feeds carry a price
//! chosen by the caller. No lending pool, token or balance is involved.

#[cfg(test)]
mod test;
mod wire;

pub use wire::State;
use wire::{Asset, FeedClient, GuardClient, PriceData};

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    Env, Symbol,
};

const DECIMALS: u32 = 14;
const SCALE: i128 = 100_000_000_000_000;
/// The net asset value, and the honest price that both feeds hold between calls.
pub const NAV: i128 = SCALE;
/// USD 1,000 per tUSTRY.
pub const MAX_PRICE: i128 = 1_000 * SCALE;
pub const COLLATERAL_FACTOR_BPS: u32 = 9_000;
const BPS: i128 = 10_000;

/// Well inside the NAV age limit in the guard's config (4 days).
const UPKEEP_SECS: u64 = 86_400;
// Shorter than the guard's 30 and 60 days on purpose. After a long pause one call pays the rent
// for all code, most of it for the guard's 60 days, and a transaction cannot pay more than
// 2^32 stroops (429 XLM).
const TTL_THRESHOLD: u32 = 7 * 17_280;
const TTL_TARGET: u32 = 14 * 17_280;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    /// The price is not between 1 unit and `MAX_PRICE`.
    InvalidPrice = 1,
}

#[contracttype]
#[derive(Clone)]
pub struct Parts {
    pub feed_a: Address,
    pub feed_b: Address,
    pub guard_without_nav: Address,
    pub guard_with_nav: Address,
}

#[contracttype]
enum Key {
    Parts,
    Upkeep,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedAnswer {
    pub price: i128,
    /// USD a pool would lend against 1 tUSTRY at this price.
    pub would_lend: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardAnswer {
    /// None on HALT, as in the guard's SEP-40 reads.
    pub price: Option<i128>,
    pub state: State,
    pub reasons: u32,
    pub would_lend: i128,
}

/// Prices and USD amounts have 14 decimals.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Outcome {
    pub attack_price: i128,
    pub nav: i128,
    pub collateral_factor_bps: u32,
    pub single_feed: FeedAnswer,
    pub guard_without_nav: GuardAnswer,
    pub guard_with_nav: GuardAnswer,
    pub timestamp: u64,
}

#[contractevent(data_format = "single-value")]
pub struct Attacked {
    pub outcome: Outcome,
}

fn asset(env: &Env) -> Asset {
    Asset::Other(Symbol::new(env, "tUSTRY"))
}

fn set_feeds(env: &Env, parts: &Parts, price: i128) {
    let data = PriceData {
        price,
        timestamp: env.ledger().timestamp(),
    };
    for feed in [&parts.feed_a, &parts.feed_b] {
        FeedClient::new(env, feed).set_sep(&asset(env), &data, &DECIMALS);
    }
}

// Publishing on every call would write a new guard entry each time. Two visitors who
// simulated together would then fail each other. Once a day keeps the footprint the same.
fn upkeep(env: &Env, parts: &Parts) {
    let now = env.ledger().timestamp();
    let store = env.storage().instance();
    if store
        .get::<_, u64>(&Key::Upkeep)
        .is_some_and(|last| now - last < UPKEEP_SECS)
    {
        return;
    }
    // Both guards store a round here, so the feeds must be honest first.
    set_feeds(env, parts, NAV);
    GuardClient::new(env, &parts.guard_with_nav).publish_nav(
        &asset(env),
        &env.current_contract_address(),
        &NAV,
        &now,
    );
    GuardClient::new(env, &parts.guard_without_nav).refresh(&asset(env));
    store.set(&Key::Upkeep, &now);
    store.extend_ttl(TTL_THRESHOLD, TTL_TARGET);
    for feed in [&parts.feed_a, &parts.feed_b] {
        env.deployer()
            .extend_ttl(feed.clone(), TTL_THRESHOLD, TTL_TARGET);
    }
}

fn would_lend(price: i128) -> i128 {
    price * i128::from(COLLATERAL_FACTOR_BPS) / BPS
}

// `evaluate` stores nothing, so a false price never becomes a later fallback.
fn ask_guard(env: &Env, guard: &Address) -> GuardAnswer {
    let report = GuardClient::new(env, guard).evaluate(&asset(env));
    let price = (report.state != State::Halt).then_some(report.price);
    GuardAnswer {
        price,
        state: report.state,
        reasons: report.reasons,
        would_lend: price.map_or(0, would_lend),
    }
}

#[contract]
pub struct Playground;

#[contractimpl]
impl Playground {
    /// Takes over and locks two configured guards that nominated this contract as admin.
    /// It has no function that uses the admin role afterwards.
    pub fn __constructor(env: Env, parts: Parts) {
        for guard in [&parts.guard_without_nav, &parts.guard_with_nav] {
            let guard = GuardClient::new(&env, guard);
            guard.accept_admin();
            guard.finalize_setup();
        }
        upkeep(&env, &parts);
        env.storage().instance().set(&Key::Parts, &parts);
    }

    /// Puts `price` (USD, 14 decimals) into both feeds, asks the three oracles and puts the
    /// honest price back. Needs no authorization.
    pub fn attack(env: Env, price: i128) -> Outcome {
        if !(1..=MAX_PRICE).contains(&price) {
            panic_with_error!(&env, Error::InvalidPrice);
        }
        let parts: Parts = env.storage().instance().get(&Key::Parts).unwrap();
        upkeep(&env, &parts);

        set_feeds(&env, &parts, price);
        let single = FeedClient::new(&env, &parts.feed_a)
            .lastprice(&asset(&env))
            .unwrap()
            .price;
        let outcome = Outcome {
            attack_price: price,
            nav: NAV,
            collateral_factor_bps: COLLATERAL_FACTOR_BPS,
            single_feed: FeedAnswer {
                price: single,
                would_lend: would_lend(single),
            },
            guard_without_nav: ask_guard(&env, &parts.guard_without_nav),
            guard_with_nav: ask_guard(&env, &parts.guard_with_nav),
            timestamp: env.ledger().timestamp(),
        };
        set_feeds(&env, &parts, NAV);

        Attacked {
            outcome: outcome.clone(),
        }
        .publish(&env);
        outcome
    }
}
