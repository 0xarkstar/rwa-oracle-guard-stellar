//! What the three oracles serve: the mirrored prices, a false one, and back.
use crate::wire::{Asset, FeedClient, GuardClient, GuardReport, PriceData, State};
use crate::{Error, Key, Parts, Target, MAX_PRICE, SCALE};
use soroban_sdk::{contracttype, panic_with_error, Address, Env, Symbol};

/// Blend refuses a price older than a day. The dollar's price is a constant without a source,
/// so it is written again this often.
const UPKEEP_SECS: u64 = 43_200;
/// A larger step of the issuer's value than this is published at once.
const VALUE_STEP_BPS: i128 = 1;
/// The guard takes a publisher's values only in order of their times. A false value and its
/// correction need two times. Starting an hour before the source's time leaves room for 1,800
/// attacks an hour before the desk refuses them for a while.
const PUBLISH_LAG_SECS: u64 = 3_600;
/// The most that one attack on the value publishes: the false value, two steps back and the
/// mirrored value.
const ATTACK_TIMES: u64 = 4;
/// The guard's age limit for a published value.
const VALUE_AGE_SECS: u64 = 345_600;
// As in the playground: short, because a transaction cannot pay more than 429 XLM and after a
// long pause one call pays the rent for all code.
const TTL_THRESHOLD: u32 = 7 * 17_280;
const TTL_TARGET: u32 = 14 * 17_280;

/// The mirrored prices with the times their sources gave them.
#[contracttype]
#[derive(Clone)]
pub(crate) struct Mirrored {
    pub market: PriceData,
    pub value: PriceData,
}

/// The state of the last upkeep.
#[contracttype]
#[derive(Clone)]
pub(crate) struct Held {
    at: u64,
    prices: Mirrored,
    /// The time under which the guard got its last value.
    pub published: u64,
}

/// What each pool's oracle serves during an attack.
pub(crate) struct Served {
    pub market_price: Option<i128>,
    pub market: GuardReport,
    pub value: i128,
    pub both_price: Option<i128>,
    pub both: GuardReport,
    /// The value that the guard with the value held before, and the last price it gave.
    accepted: Option<i128>,
    usable: i128,
}

fn set_feed(env: &Env, feed: &Address, asset: &Address, data: &PriceData) {
    FeedClient::new(env, feed).set_price(&Asset::Stellar(asset.clone()), data);
}

fn set_market(env: &Env, parts: &Parts, asset: &Address, data: &PriceData) {
    for feed in [&parts.feed_a, &parts.feed_b] {
        set_feed(env, feed, asset, data);
    }
}

fn refresh(env: &Env, guard: &Address, asset: &Address) -> GuardReport {
    GuardClient::new(env, guard).refresh(&Asset::Stellar(asset.clone()))
}

fn status(env: &Env, guard: &Address, asset: &Address) -> GuardReport {
    GuardClient::new(env, guard).status(&Asset::Stellar(asset.clone()))
}

// What a pool with this oracle gets.
fn price_of(env: &Env, oracle: &Address, asset: &Address) -> Option<i128> {
    let answer = FeedClient::new(env, oracle).try_lastprice(&Asset::Stellar(asset.clone()));
    answer.ok()?.ok()?.map(|data| data.price)
}

fn now(env: &Env, price: i128) -> PriceData {
    PriceData {
        price,
        timestamp: env.ledger().timestamp(),
    }
}

// The time under which the guard gets its next value.
fn next_time(env: &Env, held: &Held) -> u64 {
    let source = held.prices.value.timestamp.min(env.ledger().timestamp());
    source
        .saturating_sub(PUBLISH_LAG_SECS)
        .max(held.published + 1)
}

// Has the guard with the value take `value` and store a new round for its pool. False if attacks
// have used up every time until now. The guard then keeps the value it has.
fn publish(env: &Env, parts: &Parts, held: &mut Held, value: i128) -> bool {
    let now = env.ledger().timestamp();
    let ts = next_time(env, held);
    if ts > now || now - ts > VALUE_AGE_SECS {
        // The guard takes no value older than its limit and counts the one it has as stale.
        refresh(env, &parts.both_guard, &parts.collateral);
        return ts <= now;
    }
    held.published = ts;
    GuardClient::new(env, &parts.both_guard).publish_nav(
        &Asset::Stellar(parts.collateral.clone()),
        &env.current_contract_address(),
        &value,
        &ts,
    );
    true
}

/// Whether an attack on the value could be made and taken back now.
pub(crate) fn has_room(env: &Env) -> bool {
    let held: Held = env.storage().instance().get(&Key::Held).unwrap();
    next_time(env, &held) + ATTACK_TIMES - 1 <= env.ledger().timestamp()
}

// A mirror that fails or answers nonsense must not stop the desk.
fn mirrored(env: &Env, mirror: &Address, held: Option<&PriceData>) -> PriceData {
    match FeedClient::new(env, mirror).try_lastprice(&Asset::Other(Symbol::new(env, "USTRY"))) {
        Ok(Ok(Some(data))) if (1..=MAX_PRICE).contains(&data.price) => data,
        _ => held
            .cloned()
            .unwrap_or_else(|| panic_with_error!(env, Error::NoMirror)),
    }
}

/// Reads the mirrors and does the upkeep if it is due. Publishing the value on every call would
/// write a new guard entry each time, and two visitors who simulated together would then fail
/// each other.
pub(crate) fn read(env: &Env, parts: &Parts) -> Mirrored {
    let store = env.storage().instance();
    let old: Option<Held> = store.get(&Key::Held);
    let last = old.as_ref().map(|h| &h.prices);
    let prices = Mirrored {
        market: mirrored(env, &parts.market_mirror, last.map(|p| &p.market)),
        value: mirrored(env, &parts.value_mirror, last.map(|p| &p.value)),
    };
    let at = env.ledger().timestamp();
    let due = old.as_ref().is_none_or(|old| {
        let published = old.prices.value.price;
        at - old.at >= UPKEEP_SECS
            || (prices.value.price - published).abs() * 10_000 > published * VALUE_STEP_BPS
    });
    if !due {
        return prices;
    }
    let mut held = Held {
        at,
        prices: prices.clone(),
        published: old.as_ref().map_or(0, |h| h.published),
    };
    if !publish(env, parts, &mut held, prices.value.price) {
        // Still due, so the next call tries again.
        let old = old.as_ref().unwrap();
        held.at = old.at;
        held.prices.value = old.prices.value.clone();
    }
    let dollar = now(env, SCALE);
    set_feed(env, &parts.value_feed, &parts.loan, &dollar);
    set_market(env, parts, &parts.loan, &dollar);
    for guard in [&parts.market_guard, &parts.both_guard] {
        refresh(env, guard, &parts.loan);
    }
    store.set(&Key::Held, &held);
    store.extend_ttl(TTL_THRESHOLD, TTL_TARGET);
    for feed in [&parts.feed_a, &parts.feed_b, &parts.value_feed] {
        env.deployer()
            .extend_ttl(feed.clone(), TTL_THRESHOLD, TTL_TARGET);
    }
    prices
}

/// Copies the mirrored prices into the feeds, with their sources' times, and has both guards
/// store them. With an old market price the guards then give none.
pub(crate) fn serve(env: &Env, parts: &Parts, prices: &Mirrored) -> [GuardReport; 2] {
    let asset = &parts.collateral;
    set_feed(env, &parts.value_feed, asset, &prices.value);
    set_market(env, parts, asset, &prices.market);
    [&parts.market_guard, &parts.both_guard].map(|guard| refresh(env, guard, asset))
}

/// Makes the target false. What stays honest counts as current during the attack, so that its
/// age does not decide the result.
pub(crate) fn falsify(
    env: &Env,
    parts: &Parts,
    prices: &Mirrored,
    target: Target,
    price: i128,
) -> Served {
    let asset = &parts.collateral;
    let before = status(env, &parts.both_guard, asset);
    let pick = |honest: &PriceData, other: Target| {
        if target == other {
            honest.price
        } else {
            price
        }
    };
    let value = pick(&prices.value, Target::Market);
    set_feed(env, &parts.value_feed, asset, &now(env, value));
    let market = now(env, pick(&prices.market, Target::Value));
    set_market(env, parts, asset, &market);
    let market = refresh(env, &parts.market_guard, asset);
    if target == Target::Market {
        refresh(env, &parts.both_guard, asset);
    } else {
        publish_values(env, parts, &[value]);
    }
    Served {
        market_price: price_of(env, &parts.market_guard, asset),
        market,
        value,
        both_price: price_of(env, &parts.both_oracle, asset),
        both: status(env, &parts.both_guard, asset),
        accepted: before.nav_usd,
        usable: before.price,
    }
}

fn publish_values(env: &Env, parts: &Parts, values: &[i128]) {
    let store = env.storage().instance();
    let mut held: Held = store.get(&Key::Held).unwrap();
    for value in values {
        publish(env, parts, &mut held, *value);
    }
    store.set(&Key::Held, &held);
}

/// Puts back what `falsify` changed, or fails.
pub(crate) fn restore(
    env: &Env,
    parts: &Parts,
    prices: &Mirrored,
    target: Target,
    price: i128,
    served: &Served,
) {
    if target != Target::Market {
        let held: Held = env.storage().instance().get(&Key::Held).unwrap();
        let value = held.prices.value.price;
        // The guard adopted a false value that is within its limit for one step. The way back
        // can be just above that limit, which is relative, so it takes two steps.
        let adopted = served
            .accepted
            .filter(|old| *old != price && served.both.nav_usd == Some(price));
        if let Some(old) = adopted {
            publish_values(env, parts, &[old + (price - old) / 2, old]);
        }
        if adopted != Some(value) {
            publish_values(env, parts, &[value]);
        }
    }
    let [market, mut both] = serve(env, parts, prices);
    // With an old market price, or in a real fall, a guard halts again and keeps the last price
    // it gave. That must not be the false one.
    let mut again = false;
    for (guard, now_halted, attacked, usable) in [
        (
            &parts.market_guard,
            &market,
            &served.market,
            prices.market.price,
        ),
        (&parts.both_guard, &both, &served.both, served.usable),
    ] {
        if now_halted.state == State::Halt && attacked.state != State::Halt {
            set_market(env, parts, &parts.collateral, &now(env, usable));
            refresh(env, guard, &parts.collateral);
            again = true;
        }
    }
    if again {
        [_, both] = serve(env, parts, prices);
    }
    // The guard may refuse the way back: it also compares a value with that of a day ago, and
    // moves a price into its band around the value.
    let value_kept = both.nav_usd == served.accepted || both.nav_usd == Some(prices.value.price);
    let price_kept = both.state != State::Halt || both.price == served.usable;
    if !value_kept || !price_kept {
        panic_with_error!(env, Error::NotRestored);
    }
}
