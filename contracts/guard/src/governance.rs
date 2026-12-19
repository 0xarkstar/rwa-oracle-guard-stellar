use super::*;

#[contracttype]
#[derive(Clone)]
pub enum Action {
    Configure(Asset),
    Unhalt(Asset),
    ClearIssuer(Asset),
    ClearChallenge(Asset),
    Guardian,
    Admin,
}

#[contracttype]
#[derive(Clone)]
pub struct Proposal {
    pub eta: u64,
    pub change: Change,
}

#[contracttype]
#[derive(Clone)]
pub enum Change {
    Asset(AssetConfig),
    Role(Address),
    Clear,
}

fn slot(env: &Env, action: Action) -> Key {
    // Transferring control invalidates every outstanding authorization.
    Key::Queued(
        env.storage().instance().get(&Key::Epoch).unwrap_or(0),
        action,
    )
}

pub(super) fn invalidate(env: &Env, action: Action) {
    env.storage().persistent().remove(&slot(env, action));
}

pub(super) fn guardian(env: &Env) -> Address {
    env.storage().instance().get(&Key::Guardian).unwrap()
}

pub(super) fn finalized(env: &Env) -> bool {
    env.storage().instance().has(&Key::Finalized)
}

pub(super) fn schedule(env: &Env, action: Action, change: Change) {
    let delay: u64 = env.storage().instance().get(&Key::Delay).unwrap();
    let immediate = !finalized(env) && !matches!(action, Action::Admin);
    let eta = env.ledger().timestamp() + if immediate { 0 } else { delay };
    let key = slot(env, action.clone());
    env.storage()
        .persistent()
        .set(&key, &Proposal { eta, change });
    if immediate {
        Guard::execute(env.clone(), action);
    } else {
        extend_ttl(env, &[key]);
        events::Queued { action, eta }.publish(env);
    }
}

fn take(env: &Env, action: Action) -> Proposal {
    let p = Guard::proposal(env.clone(), action.clone())
        .unwrap_or_else(|| panic_with_error!(env, Error::NoProposal));
    if env.ledger().timestamp() < p.eta {
        panic_with_error!(env, Error::TooEarly);
    }
    invalidate(env, action);
    p
}

fn valid(roles: &Vec<Address>, quorum: u32) -> bool {
    quorum > 0
        && roles.len() >= quorum
        && roles
            .iter()
            .enumerate()
            .all(|(i, role)| roles.first_index_of(role) == Some(i as u32))
}

#[contractimpl]
impl Guard {
    pub fn finalize_setup(env: Env) {
        require_admin(&env);
        env.storage().instance().set(&Key::Finalized, &true);
        extend_ttl(&env, &[]);
        events::SetupFinalized {}.publish(&env);
    }

    pub fn setup_finalized(env: Env) -> bool {
        finalized(&env)
    }

    pub fn proposal(env: Env, action: Action) -> Option<Proposal> {
        env.storage().persistent().get(&slot(&env, action))
    }

    pub fn cancel(env: Env, action: Action) {
        guardian(&env).require_auth();
        invalidate(&env, action);
    }

    pub fn propose_admin(env: Env, admin: Address) {
        require_admin(&env);
        schedule(&env, Action::Admin, Change::Role(admin));
    }

    pub fn accept_admin(env: Env) {
        let Change::Role(admin) = take(&env, Action::Admin).change else {
            unreachable!()
        };
        admin.require_auth();
        if admin == guardian(&env) {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        let store = env.storage().instance();
        let epoch: u64 = store.get(&Key::Epoch).unwrap_or(0);
        store.set(&Key::Epoch, &(epoch + 1));
        store.set(&Key::Admin, &admin);
        extend_ttl(&env, &[]);
    }

    pub fn set_guardian(env: Env, address: Address) {
        require_admin(&env);
        schedule(&env, Action::Guardian, Change::Role(address));
    }

    pub fn execute(env: Env, action: Action) {
        let p = take(&env, action.clone());
        match (action, p.change) {
            (Action::Configure(asset), Change::Asset(cfg)) => configure(&env, asset, cfg),
            (Action::Unhalt(asset), Change::Clear) => set_halt(&env, asset, false),
            (Action::ClearIssuer(asset), Change::Clear) => {
                set_issuer(&env, asset, IssuerFlag::None)
            }
            (Action::ClearChallenge(asset), Change::Clear) => set_challenge(&env, asset, false),
            (Action::Guardian, Change::Role(address)) => {
                let store = env.storage().instance();
                if store.get::<_, Address>(&Key::Admin) == Some(address.clone()) {
                    panic_with_error!(&env, Error::InvalidConfig);
                }
                store.set(&Key::Guardian, &address);
            }
            _ => panic_with_error!(&env, Error::InvalidConfig),
        }
    }

    pub fn clear_challenge(env: Env, asset: Asset) {
        require_admin(&env);
        if config(&env, &asset).challenge_contract.is_some() {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        schedule(&env, Action::ClearChallenge(asset), Change::Clear);
    }

    pub fn guardian_halt(env: Env, asset: Asset) {
        guardian(&env).require_auth();
        set_halt(&env, asset, true);
    }

    pub fn revoke_publisher(env: Env, asset: Asset, address: Address) {
        revoke(&env, asset, address, true);
    }

    pub fn revoke_attester(env: Env, asset: Asset, address: Address) {
        revoke(&env, asset, address, false);
    }

    pub fn set_asset(env: Env, asset: Asset, config: AssetConfig) {
        require_admin(&env);
        let s = &config.schedule;
        let t = &config.thresholds;
        let snapshots_disabled = config.attesters.is_empty() && config.min_attesters == 0;
        if config
            .nav
            .as_ref()
            .is_some_and(|nav| !valid(&nav.publishers, nav.nav_quorum))
            || (!snapshots_disabled && !valid(&config.attesters, config.min_attesters))
            || (!config.watch_holders.is_empty() && config.token.is_none())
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
        schedule(&env, Action::Configure(asset), Change::Asset(config));
    }
}

fn configure(env: &Env, asset: Asset, config: AssetConfig) {
    let mut quarantine = None;
    let store = env.storage().persistent();
    let key = Key::Config(asset.clone());
    if let Some(old) = store.get::<_, AssetConfig>(&key) {
        let old_nav = old.nav.as_ref();
        let new_nav = config.nav.as_ref();
        let quote_changed = old_nav.map(|n| n.quote) != new_nav.map(|n| n.quote);
        if quote_changed {
            store.remove(&Key::Nav(asset.clone()));
            store.remove(&Key::Count(asset.clone()));
            store.remove(&Key::PendingNav(asset.clone()));
        }
        if quote_changed
            || old_nav
                .zip(new_nav)
                .is_some_and(|(a, b)| a.publishers != b.publishers || a.nav_quorum != b.nav_quorum)
        {
            store.remove(&Key::Votes(asset.clone()));
            store.remove(&Key::NavDisagree(asset.clone()));
        }
        if old.attesters != config.attesters {
            store.remove(&Key::Snapshot(asset.clone()));
        }
        if config.challenge_contract.is_some() {
            invalidate(env, Action::ClearChallenge(asset.clone()));
        }
        if finalized(env) {
            quarantine = transition::configure(env, &asset, old, &config);
        }
    } else {
        let mut assets = Guard::assets(env.clone());
        assets.push_back(asset.clone());
        store.set(&Key::Assets, &assets);
    }
    store.set(&key, &config);
    extend_ttl(env, &[Key::Assets, key]);
    if let Some(active) = quarantine {
        emergency(env, &asset, SOURCE_CHANGE, active);
    }
    events::AssetConfigured { asset }.publish(env);
}

pub(super) fn loosened(old: &AssetConfig, new: &AssetConfig) -> bool {
    let (a, b) = (&old.thresholds, &new.thresholds);
    b.nav_dev_caution_bps > a.nav_dev_caution_bps
        || b.nav_dev_halt_bps > a.nav_dev_halt_bps
        || b.max_dispersion_bps > a.max_dispersion_bps
        || b.min_sources < a.min_sources
        || old
            .nav
            .as_ref()
            .zip(new.nav.as_ref())
            .is_some_and(|(a, b)| {
                b.nav_quorum < a.nav_quorum
                    || b.nav_agree_bps > a.nav_agree_bps
                    || b.jump_tolerance_bps > a.jump_tolerance_bps
                    || b.expected_daily_accrual_bps > a.expected_daily_accrual_bps
            })
}

fn revoke(env: &Env, asset: Asset, address: Address, publisher: bool) {
    guardian(env).require_auth();
    let mut cfg = config(env, &asset);
    let roles = if publisher {
        &mut cfg
            .nav
            .as_mut()
            .unwrap_or_else(|| panic_with_error!(env, Error::InvalidData))
            .publishers
    } else {
        &mut cfg.attesters
    };
    let i = roles
        .first_index_of(address)
        .unwrap_or_else(|| panic_with_error!(env, Error::InvalidData));
    roles.remove(i);
    let store = env.storage().persistent();
    store.set(&Key::Config(asset.clone()), &cfg);
    store.remove(&if publisher {
        Key::Votes(asset.clone())
    } else {
        Key::Snapshot(asset.clone())
    });
    invalidate(env, Action::Configure(asset.clone()));
    // Removing a dissenting observation must never restore service.
    set_halt(env, asset, true);
}
