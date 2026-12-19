#![no_std]

mod evaluate;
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
}

#[contracttype]
enum Key {
    Admin,
    Assets,
    Timestamp,
    Config(Asset),
    Nav(Asset),
    Previous(Asset),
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
    pub fn __constructor(env: Env, admin: Address) {
        admin.require_auth();
        env.storage().instance().set(&Key::Admin, &admin);
        extend_ttl(&env, &[]);
        events::Initialized { admin }.publish(&env);
    }

    pub fn set_asset(env: Env, asset: Asset, config: AssetConfig) {
        require_admin(&env);
        let s = &config.schedule;
        let t = &config.thresholds;
        if (!config.watch_holders.is_empty() && config.token.is_none())
            || config
                .token
                .as_ref()
                .is_some_and(|token| !is_contract(token))
            || config
                .sources
                .iter()
                .chain(config.fx.iter())
                .any(|feed| !feed.source.has_contract_address())
            || t.nav_dev_halt_bps < t.nav_dev_caution_bps
            || t.min_volume_24h_usd < 0
            || (!s.always_open
                && (s.open_minute == s.close_minute
                    || s.open_minute >= 1440
                    || s.close_minute > 1440
                    || s.weekday_mask > 127))
        {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        let store = env.storage().persistent();
        let key = Key::Config(asset.clone());
        if let Some(old) = store.get::<_, AssetConfig>(&key) {
            if old.nav.quote != config.nav.quote {
                store.remove(&Key::Nav(asset.clone()));
                store.remove(&Key::Previous(asset.clone()));
            }
        } else {
            let mut assets = Self::assets(env.clone());
            assets.push_back(asset.clone());
            store.set(&Key::Assets, &assets);
        }
        store.set(&key, &config);
        extend_ttl(&env, &[Key::Assets, key]);
        events::AssetConfigured { asset }.publish(&env);
    }

    pub fn publish_nav(env: Env, asset: Asset, nav: i128, ts: u64) {
        config(&env, &asset).nav.publisher.require_auth();
        let store = env.storage().persistent();
        let key = Key::Nav(asset.clone());
        if nav <= 0 || ts > env.ledger().timestamp() {
            panic_with_error!(&env, Error::InvalidData);
        }
        if let Some(last) = store.get::<_, PriceData>(&key) {
            if ts <= last.timestamp {
                panic_with_error!(&env, Error::InvalidData);
            }
            store.set(&Key::Previous(asset.clone()), &last);
        }
        store.set(
            &key,
            &PriceData {
                price: nav,
                timestamp: ts,
            },
        );
        events::NavPublished {
            asset: asset.clone(),
            nav,
            ts,
        }
        .publish(&env);
        Self::refresh(env, asset);
    }

    pub fn post_snapshot(env: Env, asset: Asset, snapshot: MarketSnapshot) {
        config(&env, &asset).attester.require_auth();
        let key = Key::Snapshot(asset.clone());
        let store = env.storage().persistent();
        if snapshot.ts > env.ledger().timestamp()
            || snapshot.volume_24h_usd < 0
            || snapshot.depth_usd < 0
            || store
                .get::<_, MarketSnapshot>(&key)
                .is_some_and(|last| last.ts > snapshot.ts)
        {
            panic_with_error!(&env, Error::InvalidData);
        }
        store.set(&key, &snapshot);
        events::SnapshotPosted {
            asset: asset.clone(),
            snapshot,
        }
        .publish(&env);
        Self::refresh(env, asset);
    }

    pub fn issuer_flag(env: Env, asset: Asset, flag: IssuerFlag) {
        config(&env, &asset).issuer.require_auth();
        env.storage()
            .persistent()
            .set(&Key::Issuer(asset.clone()), &flag);
        events::IssuerChanged {
            asset: asset.clone(),
            flag,
        }
        .publish(&env);
        Self::refresh(env, asset);
    }

    pub fn admin_halt(env: Env, asset: Asset, active: bool) {
        require_admin(&env);
        env.storage()
            .persistent()
            .set(&Key::Halted(asset.clone()), &active);
        events::AdminHalt {
            asset: asset.clone(),
            active,
        }
        .publish(&env);
        Self::refresh(env, asset);
    }

    pub fn set_challenge_flag(env: Env, asset: Asset, active: bool) {
        config(&env, &asset)
            .challenge_contract
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoChallengeContract))
            .require_auth();
        env.storage()
            .persistent()
            .set(&Key::Challenged(asset.clone()), &active);
        events::ChallengeChanged {
            asset: asset.clone(),
            active,
        }
        .publish(&env);
        Self::refresh(env, asset);
    }

    pub fn evaluate(env: Env, asset: Asset) -> GuardReport {
        let cfg = config(&env, &asset);
        Self::evaluate_config(&env, asset, &cfg)
    }

    fn evaluate_config(env: &Env, asset: Asset, cfg: &AssetConfig) -> GuardReport {
        let store = env.storage().persistent();
        let input = Inputs {
            nav: store.get(&Key::Nav(asset.clone())),
            previous: store.get(&Key::Previous(asset.clone())),
            snapshot: store.get(&Key::Snapshot(asset.clone())),
            issuer: store.get(&Key::Issuer(asset.clone())).unwrap_or_default(),
            challenged: store.get(&Key::Challenged(asset.clone())).unwrap_or(false),
            halted: store.get(&Key::Halted(asset.clone())).unwrap_or(false),
            last_open_normal: store.get(&Key::LastOpenNormal(asset.clone())),
            last_normal: store.get(&Key::LastNormal(asset.clone())),
            last_usable: store.get(&Key::LastUsable(asset)),
        };
        evaluate::evaluate(env, cfg, &input)
    }

    pub fn refresh(env: Env, asset: Asset) -> GuardReport {
        let cfg = config(&env, &asset);
        let report = Self::evaluate_config(&env, asset.clone(), &cfg);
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
            store.set(&Key::LastNormal(asset.clone()), &report.price);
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
                Key::Previous(asset.clone()),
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

#[cfg(test)]
mod test;
