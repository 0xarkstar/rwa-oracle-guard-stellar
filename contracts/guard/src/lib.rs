#![no_std]

mod evaluate;
mod governance;
mod observations;
mod transition;
pub use governance::{Action, Change, Proposal};
pub mod events;
mod sources;
mod types;
pub use types::*;

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, Address,
    Env, Vec,
};

const HISTORY: u32 = 64;
const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_TARGET: u32 = 60 * 17_280;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 2,
    UnknownAsset = 3,
    InvalidConfig = 4,
    InvalidData = 5,
    NoChallengeContract = 6,
    NoRound = 7,
    TooEarly = 8,
    NoProposal = 9,
}

#[contracttype]
enum Key {
    Admin,
    Guardian,
    Delay,
    Epoch,
    Finalized,
    Queued(u64, Action),
    Transition(Asset),
    Assets,
    Timestamp,
    Config(Asset),
    Nav(Asset),
    Count(Asset),
    Checkpoint(Asset, u64),
    PendingNav(Asset),
    NavDisagree(Asset),
    Votes(Asset),
    Snapshot(Asset),
    Issuer(Asset),
    Challenged(Asset),
    Halted(Asset),
    LastNormal(Asset),
    LastOpenNormal(Asset),
    LastUsable(Asset),
    Latest(Asset),
    History(Asset),
}

fn extend_ttl(env: &Env, keys: &[Key]) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_TARGET);
    let store = env.storage().persistent();
    for key in keys {
        if store.has(key) {
            store.extend_ttl(key, TTL_THRESHOLD, TTL_TARGET);
        }
    }
}

fn is_contract(address: &Address) -> bool {
    address.to_string().to_bytes().first() == Some(b'C')
}

fn round_start(timestamp: u64) -> u64 {
    timestamp - timestamp % u64::from(RESOLUTION)
}

fn require_admin(env: &Env) {
    let admin: Address = env
        .storage()
        .instance()
        .get(&Key::Admin)
        .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized));
    admin.require_auth();
}

fn config(env: &Env, asset: &Asset) -> AssetConfig {
    env.storage()
        .persistent()
        .get(&Key::Config(asset.clone()))
        .unwrap_or_else(|| panic_with_error!(env, Error::UnknownAsset))
}

fn history(env: &Env, asset: &Asset) -> Vec<GuardRound> {
    env.storage()
        .persistent()
        .get(&Key::History(asset.clone()))
        .unwrap_or_else(|| Vec::new(env))
}

fn sep40_price(round: GuardRound) -> Option<PriceData> {
    (round.price > 0).then_some(PriceData {
        price: round.price,
        timestamp: round.timestamp,
    })
}

#[contract]
pub struct Guard;

#[contractimpl]
impl Guard {
    pub fn __constructor(env: Env, admin: Address, guardian: Address, delay: u64) {
        if delay == 0 || admin == guardian {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        admin.require_auth();
        env.storage().instance().set(&Key::Guardian, &guardian);
        env.storage().instance().set(&Key::Delay, &delay);
        env.storage().instance().set(&Key::Admin, &admin);
        extend_ttl(&env, &[]);
        events::Initialized { admin }.publish(&env);
    }

    pub fn pending_nav(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage().persistent().get(&Key::PendingNav(asset))
    }

    pub fn publish_nav(env: Env, asset: Asset, publisher: Address, nav: i128, ts: u64) {
        let cfg = config(&env, &asset)
            .nav
            .unwrap_or_else(|| panic_with_error!(&env, Error::InvalidData));
        observations::submit(&env, &asset, &cfg, publisher, nav, ts);
        events::NavPublished {
            asset: asset.clone(),
            nav,
            ts,
        }
        .publish(&env);
        Self::refresh(env, asset);
    }

    pub fn post_snapshot(env: Env, asset: Asset, attester: Address, snapshot: MarketSnapshot) {
        observations::post(&env, &asset, &config(&env, &asset), attester, &snapshot);
        events::SnapshotPosted {
            asset: asset.clone(),
            snapshot,
        }
        .publish(&env);
        Self::refresh(env, asset);
    }

    pub fn issuer_flag(env: Env, asset: Asset, flag: IssuerFlag) {
        if matches!(flag, IssuerFlag::None) {
            panic_with_error!(&env, Error::InvalidData);
        }
        config(&env, &asset).issuer.require_auth();
        set_issuer(&env, asset, flag);
    }

    pub fn clear_issuer(env: Env, asset: Asset) {
        require_admin(&env);
        config(&env, &asset);
        governance::schedule(&env, Action::ClearIssuer(asset), Change::Clear);
    }

    pub fn admin_halt(env: Env, asset: Asset, active: bool) {
        require_admin(&env);
        if active {
            set_halt(&env, asset, true);
        } else {
            config(&env, &asset);
            governance::schedule(&env, Action::Unhalt(asset), Change::Clear);
        }
    }

    pub fn set_challenge_flag(env: Env, asset: Asset, active: bool) {
        config(&env, &asset)
            .challenge_contract
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoChallengeContract))
            .require_auth();
        set_challenge(&env, asset, active);
    }

    pub fn evaluate(env: Env, asset: Asset) -> GuardReport {
        let cfg = config(&env, &asset);
        Self::evaluate_config(&env, asset, &cfg, false)
    }

    fn evaluate_config(env: &Env, asset: Asset, cfg: &AssetConfig, persist: bool) -> GuardReport {
        let store = env.storage().persistent();
        let input = Inputs {
            nav: store.get(&Key::Nav(asset.clone())),
            pending: store.has(&Key::PendingNav(asset.clone())),
            disagree: store.has(&Key::NavDisagree(asset.clone())),
            snapshot: observations::snapshot(env, &asset, cfg),
            issuer: store.get(&Key::Issuer(asset.clone())).unwrap_or_default(),
            challenged: store.get(&Key::Challenged(asset.clone())).unwrap_or(false),
            halted: store.get(&Key::Halted(asset.clone())).unwrap_or(false),
            last_open_normal: store.get(&Key::LastOpenNormal(asset.clone())),
            last_normal: store.get(&Key::LastNormal(asset.clone())),
            last_usable: store.get(&Key::LastUsable(asset.clone())),
            asset,
        };
        evaluate::evaluate(env, cfg, &input, persist)
    }

    pub fn refresh(env: Env, asset: Asset) -> GuardReport {
        let cfg = config(&env, &asset);
        let report = Self::evaluate_config(&env, asset.clone(), &cfg, true);
        Self::record(env, asset, &cfg, report)
    }

    fn record(env: Env, asset: Asset, cfg: &AssetConfig, report: GuardReport) -> GuardReport {
        let store = env.storage().persistent();
        let key = Key::Latest(asset.clone());
        let previous = store.get::<_, GuardReport>(&key);
        if previous.as_ref().map(|r| r.state) != Some(report.state) {
            events::StateChanged {
                asset: asset.clone(),
                state: report.state,
                reasons: report.reasons,
                timestamp: report.timestamp,
            }
            .publish(&env);
        }
        if report.state == State::Normal {
            store.set(
                &Key::LastNormal(asset.clone()),
                &PriceData {
                    price: report.price,
                    timestamp: env.ledger().timestamp(),
                },
            );
            if evaluate::is_open(&cfg.schedule, env.ledger().timestamp()) {
                store.set(&Key::LastOpenNormal(asset.clone()), &report.price);
            }
        }
        if report.state != State::Halt {
            store.set(&Key::LastUsable(asset.clone()), &report.price);
        }
        let mut rounds = history(&env, &asset);
        if previous.is_some_and(|r| r.timestamp == report.timestamp) {
            rounds.pop_back();
        } else if rounds.len() == HISTORY {
            rounds.pop_front();
        }
        // Zero reserves a slot for a halted round without exposing its fallback.
        rounds.push_back(GuardRound {
            state: report.state,
            reasons: report.reasons,
            price: if report.state == State::Halt {
                0
            } else {
                report.price
            },
            timestamp: report.timestamp,
        });
        store.set(&Key::History(asset.clone()), &rounds);
        store.set(&key, &report);
        env.storage()
            .instance()
            .set(&Key::Timestamp, &report.timestamp);
        extend_ttl(
            &env,
            &[
                Key::Assets,
                Key::Config(asset.clone()),
                Key::Nav(asset.clone()),
                Key::Count(asset.clone()),
                Key::PendingNav(asset.clone()),
                Key::NavDisagree(asset.clone()),
                Key::Votes(asset.clone()),
                Key::Transition(asset.clone()),
                Key::Snapshot(asset.clone()),
                Key::Issuer(asset.clone()),
                Key::Challenged(asset.clone()),
                Key::Halted(asset.clone()),
                Key::LastNormal(asset.clone()),
                Key::LastOpenNormal(asset.clone()),
                Key::LastUsable(asset.clone()),
                key,
                Key::History(asset),
            ],
        );
        report
    }

    pub fn status(env: Env, asset: Asset) -> GuardReport {
        env.storage()
            .persistent()
            .get(&Key::Latest(asset))
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoRound))
    }

    pub fn base(_env: Env) -> Asset {
        Asset::Other(symbol_short!("USD"))
    }

    pub fn assets(env: Env) -> Vec<Asset> {
        env.storage()
            .persistent()
            .get(&Key::Assets)
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    pub fn resolution(_env: Env) -> u32 {
        RESOLUTION
    }

    pub fn last_timestamp(env: Env) -> u64 {
        env.storage().instance().get(&Key::Timestamp).unwrap_or(0)
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        history(&env, &asset).last().and_then(sep40_price)
    }

    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        Self::round_at(env, asset, timestamp).and_then(sep40_price)
    }

    pub fn round_at(env: Env, asset: Asset, timestamp: u64) -> Option<GuardRound> {
        let timestamp = round_start(timestamp);
        history(&env, &asset)
            .iter()
            .find(|p| p.timestamp == timestamp)
    }

    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let mut result = Vec::new(&env);
        for p in history(&env, &asset).iter().rev().take(records as usize) {
            if let Some(p) = sep40_price(p) {
                result.push_back(p);
            }
        }
        (!result.is_empty()).then_some(result)
    }
}

fn set_halt(env: &Env, asset: Asset, active: bool) {
    governance::invalidate(env, Action::Unhalt(asset.clone()));
    env.storage()
        .persistent()
        .set(&Key::Halted(asset.clone()), &active);
    events::AdminHalt {
        asset: asset.clone(),
        active,
    }
    .publish(env);
    emergency(env, &asset, ADMIN_HALT, active);
}

fn set_issuer(env: &Env, asset: Asset, flag: IssuerFlag) {
    governance::invalidate(env, Action::ClearIssuer(asset.clone()));
    env.storage()
        .persistent()
        .set(&Key::Issuer(asset.clone()), &flag);
    events::IssuerChanged {
        asset: asset.clone(),
        flag,
    }
    .publish(env);
    match flag {
        IssuerFlag::Frozen => emergency(env, &asset, ISSUER_FREEZE, true),
        IssuerFlag::RedemptionsPaused => emergency(env, &asset, REDEMPTIONS_PAUSED, true),
        IssuerFlag::None => emergency(env, &asset, ISSUER_FREEZE | REDEMPTIONS_PAUSED, false),
    }
}

fn set_challenge(env: &Env, asset: Asset, active: bool) {
    governance::invalidate(env, Action::ClearChallenge(asset.clone()));
    env.storage()
        .persistent()
        .set(&Key::Challenged(asset.clone()), &active);
    events::ChallengeChanged {
        asset: asset.clone(),
        active,
    }
    .publish(env);
    emergency(env, &asset, CHALLENGED, active);
}

// Never invoke a feed or SAC on a safety write. A clear can remove a flag
// but only a fresh evaluation can promote a cached round.
fn emergency(env: &Env, asset: &Asset, bit: u32, active: bool) {
    let cfg = config(env, asset);
    let store = env.storage().persistent();
    let now = env.ledger().timestamp();
    let mut r = store
        .get::<_, GuardReport>(&Key::Latest(asset.clone()))
        .unwrap_or(GuardReport {
            state: State::Halt,
            reasons: REFRESH_REQUIRED,
            price: 0,
            nav_usd: None,
            median: None,
            sources_fresh: 0,
            sources_total: cfg.sources.len(),
            timestamp: round_start(now),
        });
    if active {
        if bit == ISSUER_FREEZE || bit == REDEMPTIONS_PAUSED {
            r.reasons &= !(ISSUER_FREEZE | REDEMPTIONS_PAUSED);
        }
        r.reasons |= bit;
    } else {
        r.reasons = (r.reasons & !bit) | REFRESH_REQUIRED;
    }
    if cfg.nav.is_none() {
        r.nav_usd = None;
        r.reasons &= !(NAV_STALE | NAV_JUMP | NAV_DEVIATION | NAV_DISAGREE | FX_STALE);
    }
    if cfg.min_attesters == 0 {
        r.reasons &= !(SNAPSHOT_STALE | THIN_MARKET);
    }
    let fallback = store
        .get::<_, PriceData>(&Key::LastNormal(asset.clone()))
        .filter(|last| now - last.timestamp <= cfg.thresholds.max_fallback_age_secs);
    if r.state == State::Halt
        || fallback.is_none()
        || r.reasons & (ADMIN_HALT | ISSUER_FREEZE | REDEMPTIONS_PAUSED) != 0
    {
        r.state = State::Halt;
        if r.price > 0 {
            r.reasons |= FALLBACK_PRICE;
        }
    } else {
        r.state = State::Caution;
        if cfg.nav.is_none() {
            r.price = fallback.unwrap().price;
            r.reasons |= FALLBACK_PRICE;
        }
    }
    r.timestamp = round_start(now);
    Guard::record(env.clone(), asset.clone(), &cfg, r);
}

#[cfg(test)]
mod test;
