#![no_std]

pub mod events;
mod guard;
#[cfg(test)]
mod test;

use guard::GuardClient;
pub use guard::{Asset, State};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, xdr::ToXdr,
    Address, BytesN, Env, IntoVal, String, Symbol, Val, Vec,
};

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub guard: Address,
    pub bond_token: Address,
    pub base_bond: i128,
    pub escalation_bps: u32,
    pub escalation_window_secs: u64,
    pub reward: i128,
    pub reveal_min_ledgers: u32,
    pub reveal_max_secs: u64,
    pub dispute_window_secs: u64,
    pub resolve_timeout_secs: u64,
    pub max_caution_secs: u64,
    pub arbiter: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Evidence {
    pub kind: Symbol,
    pub evidence_hash: BytesN<32>,
    pub uri: String,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Claim {
    LiveStateMismatch,
    Evidence(Evidence),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Disclosure {
    Hidden,
    Revealed(Claim),
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Phase {
    Committed,
    Open,
    Disputed,
    Accepted,
    Rejected,
    Expired,
    Refunded,
}

#[contracttype]
#[derive(Clone)]
pub struct Record {
    pub challenger: Address,
    pub asset: Asset,
    pub commitment: BytesN<32>,
    pub bond: i128,
    pub committed_at: u64,
    pub ledger: u32,
    pub stored_at_commit: State,
    pub round_at_commit: u64,
    pub live_at_commit: State,
    pub corrected_round: Option<u64>,
    pub phase: Phase,
    pub claim: Disclosure,
    pub revealed_at: u64,
    pub disputer: Option<Address>,
    pub caution: bool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    InvalidConfig = 3,
    InvalidAmount = 4,
    UnknownId = 5,
    WrongPhase = 6,
    TooEarly = 7,
    TooLate = 8,
    BadCommitment = 9,
    InvalidKind = 10,
    BondOverflow = 11,
    RoundChanged = 12,
}

#[contracttype]
enum Key {
    Admin,
    Config,
    Pool,
    LastId,
    Record(u64),
    Activity(Asset),
    Claimable(Address),
    EvidenceQueue(Asset, BytesN<32>),
    EvidenceReward(Asset, BytesN<32>),
    RoundReward(Asset, u64),
}

#[contracttype]
struct Activity {
    pending: u32,
    open: u32,
    flagged: u32,
    // Commit times of non-refunded settlements inside the rolling window.
    recent: Vec<u64>,
}

fn activity(env: &Env, asset: &Asset) -> Activity {
    env.storage()
        .persistent()
        .get(&Key::Activity(asset.clone()))
        .unwrap_or_else(|| Activity {
            pending: 0,
            open: 0,
            flagged: 0,
            recent: Vec::new(env),
        })
}

const TTL_THRESHOLD: u32 = 518_400;
const TTL_TARGET: u32 = 1_036_800;

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_TARGET);
}

fn save(env: &Env, key: Key, value: &impl IntoVal<Env, Val>) {
    let store = env.storage().persistent();
    store.set(&key, value);
    store.extend_ttl(&key, TTL_THRESHOLD, TTL_TARGET);
}

fn config_for_write(env: &Env) -> Config {
    extend_instance(env);
    config(env)
}

fn config(env: &Env) -> Config {
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
}

fn require_phase(env: &Env, record: &Record, phase: Phase) {
    if record.phase != phase {
        panic_with_error!(env, Error::WrongPhase);
    }
}

fn transfer(env: &Env, cfg: &Config, from: &Address, to: &Address, amount: i128) {
    token::Client::new(env, &cfg.bond_token).transfer(from, to, &amount);
}

fn prune(env: &Env, cfg: &Config, a: &mut Activity) {
    let now = env.ledger().timestamp();
    a.recent = Vec::from_iter(
        env,
        a.recent
            .iter()
            .filter(|t| now - t < cfg.escalation_window_secs),
    );
}

fn bond(env: &Env, cfg: &Config, a: &Activity) -> i128 {
    let mut amount = cfg.base_bond;
    let rate = i128::from(cfg.escalation_bps);
    for _ in 0..a.pending + a.open + a.recent.len() {
        // Round the increase up, splitting before multiplication to avoid intermediate overflow.
        let fraction = (amount % 10_000 * rate + 9_999) / 10_000;
        amount = (amount / 10_000)
            .checked_mul(rate)
            .and_then(|n| n.checked_add(fraction))
            .and_then(|n| amount.checked_add(n))
            .unwrap_or_else(|| panic_with_error!(env, Error::BondOverflow));
    }
    amount
}

fn stricter(state: State, baseline: State) -> bool {
    matches!(
        (baseline, state),
        (State::Normal, State::Caution | State::Halt) | (State::Caution, State::Halt)
    )
}

fn set_flag(env: &Env, cfg: &Config, id: u64, asset: &Asset, active: bool) -> bool {
    let guard = GuardClient::new(env, &cfg.guard);
    if let Ok(Ok(())) = guard.try_set_challenge_flag(asset, &active) {
        return true;
    }
    // Only the guard may refuse. If the caller left no room to reach it, this fails as a whole.
    guard.decimals();
    events::FlagFailed {
        id,
        asset: asset.clone(),
        active,
    }
    .publish(env);
    false
}

fn clear_caution(env: &Env, cfg: &Config, id: u64, r: &mut Record, a: &mut Activity) {
    r.caution = false;
    a.flagged -= 1;
    if a.flagged == 0 {
        set_flag(env, cfg, id, &r.asset, false);
    }
}

fn credit(env: &Env, to: Address, amount: i128) {
    let balance = Challenge::claimable(env.clone(), to.clone()) + amount;
    save(env, Key::Claimable(to), &balance);
}

// Reserve the reward in reveal order until the first eligible win.
fn reserve_evidence(env: &Env, asset: &Asset, e: &Evidence, id: u64) {
    let store = env.storage().persistent();
    if store.has(&Key::EvidenceReward(asset.clone(), e.evidence_hash.clone())) {
        return;
    }
    let key = Key::EvidenceQueue(asset.clone(), e.evidence_hash.clone());
    let mut queue = store
        .get::<_, Vec<u64>>(&key)
        .unwrap_or_else(|| Vec::new(env));
    queue.push_back(id);
    save(env, key, &queue);
}

fn settle_reward(env: &Env, id: u64, r: &Record) -> bool {
    let store = env.storage().persistent();
    let wins = r.phase == Phase::Accepted;
    match &r.claim {
        Disclosure::Revealed(Claim::Evidence(e)) => {
            let key = Key::EvidenceQueue(r.asset.clone(), e.evidence_hash.clone());
            let Some(mut queue) = store.get::<_, Vec<u64>>(&key) else {
                return false;
            };
            let index = queue.first_index_of(id).unwrap();
            if wins && index == 0 {
                store.remove(&key);
                save(
                    env,
                    Key::EvidenceReward(r.asset.clone(), e.evidence_hash.clone()),
                    &true,
                );
                return true;
            }
            queue.remove(index);
            if queue.is_empty() {
                store.remove(&key);
            } else {
                save(env, key, &queue);
            }
            false
        }
        Disclosure::Revealed(Claim::LiveStateMismatch) if wins => {
            let key = Key::RoundReward(r.asset.clone(), r.corrected_round.unwrap());
            if store.has(&key) {
                return false;
            }
            save(env, key, &true);
            true
        }
        _ => false,
    }
}

fn settle(env: &Env, cfg: &Config, id: u64, mut r: Record, outcome: Phase) {
    let mut a = activity(env, &r.asset);
    if r.phase == Phase::Committed {
        a.pending -= 1;
    } else {
        a.open -= 1;
    }
    if r.caution {
        clear_caution(env, cfg, id, &mut r, &mut a);
    }
    prune(env, cfg, &mut a);
    if outcome != Phase::Refunded
        && env.ledger().timestamp() - r.committed_at < cfg.escalation_window_secs
    {
        a.recent.push_back(r.committed_at);
    }
    save(env, Key::Activity(r.asset.clone()), &a);
    r.phase = outcome;
    save(env, Key::Record(id), &r);
    let eligible = settle_reward(env, id, &r);

    if outcome == Phase::Refunded {
        credit(env, r.challenger, r.bond);
        if let Some(disputer) = r.disputer {
            credit(env, disputer, r.bond);
        }
        events::Refund { id }.publish(env);
        return;
    }
    let wins = outcome == Phase::Accepted;
    let mut pool = Challenge::pool(env.clone());
    let reward = if eligible { cfg.reward.min(pool) } else { 0 };
    if eligible && reward < cfg.reward {
        events::PoolShort {
            id,
            requested: cfg.reward,
            paid: reward,
        }
        .publish(env);
    }
    pool -= reward;
    let share = if r.disputer.is_some() { r.bond / 2 } else { 0 };
    if !wins || r.disputer.is_some() {
        let loser = if wins {
            r.disputer.clone().unwrap()
        } else {
            r.challenger.clone()
        };
        pool += r.bond - share;
        events::Slash {
            id,
            loser,
            to_pool: r.bond - share,
            to_winner: share,
        }
        .publish(env);
    }
    env.storage().instance().set(&Key::Pool, &pool);
    if outcome == Phase::Expired {
        events::Expire { id }.publish(env);
        return;
    }
    if let Some(winner) = if wins { Some(r.challenger) } else { r.disputer } {
        credit(env, winner, r.bond + reward + share);
    }
    events::Finalize {
        id,
        challenger_wins: wins,
        reward,
    }
    .publish(env);
}

fn resolution_due(env: &Env, cfg: &Config, r: &Record) -> bool {
    (env.ledger().timestamp() - r.revealed_at).saturating_sub(cfg.dispute_window_secs)
        >= cfg.resolve_timeout_secs
}

#[contract]
pub struct Challenge;

#[contractimpl]
impl Challenge {
    pub fn __constructor(env: Env, admin: Address) {
        admin.require_auth();
        extend_instance(&env);
        env.storage().instance().set(&Key::Admin, &admin);
    }

    pub fn init(env: Env, config: Config) {
        let store = env.storage().instance();
        store.get::<_, Address>(&Key::Admin).unwrap().require_auth();
        if store.has(&Key::Config) {
            panic_with_error!(&env, Error::AlreadyInitialized);
        }
        if config.base_bond <= 0
            || config.reward < 0
            || config.escalation_bps == 0
            || config.escalation_window_secs == 0
            || config.reveal_min_ledgers == 0
            || config.reveal_max_secs < u64::from(config.reveal_min_ledgers) * 10
            || config.resolve_timeout_secs == 0
            || config.dispute_window_secs == 0
            || config.max_caution_secs == 0
        {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        store.set(&Key::Config, &config);
        extend_instance(&env);
    }

    pub fn fund(env: Env, from: Address, amount: i128) {
        from.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        transfer(
            &env,
            &config_for_write(&env),
            &from,
            &env.current_contract_address(),
            amount,
        );
        let pool = Self::pool(env.clone()) + amount;
        env.storage().instance().set(&Key::Pool, &pool);
    }

    pub fn pool(env: Env) -> i128 {
        env.storage().instance().get(&Key::Pool).unwrap_or(0)
    }

    pub fn claimable(env: Env, to: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&Key::Claimable(to))
            .unwrap_or(0)
    }

    pub fn withdraw(env: Env, to: Address) {
        to.require_auth();
        let amount = Self::claimable(env.clone(), to.clone());
        if amount == 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        env.storage()
            .persistent()
            .remove(&Key::Claimable(to.clone()));
        transfer(
            &env,
            &config_for_write(&env),
            &env.current_contract_address(),
            &to,
            amount,
        );
    }

    pub fn get(env: Env, id: u64) -> Record {
        env.storage()
            .persistent()
            .get(&Key::Record(id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::UnknownId))
    }

    pub fn open_count(env: Env, asset: Asset) -> u32 {
        activity(&env, &asset).open
    }

    pub fn required_bond(env: Env, asset: Asset) -> i128 {
        let cfg = config(&env);
        let mut a = activity(&env, &asset);
        prune(&env, &cfg, &mut a);
        bond(&env, &cfg, &a)
    }

    pub fn commit(env: Env, challenger: Address, asset: Asset, commitment: BytesN<32>) -> u64 {
        Self::commit_inner(env, challenger, asset, commitment, None)
    }

    pub fn commit_checked(
        env: Env,
        challenger: Address,
        asset: Asset,
        commitment: BytesN<32>,
        expected_round: u64,
        expected_state: State,
    ) -> u64 {
        Self::commit_inner(
            env,
            challenger,
            asset,
            commitment,
            Some((expected_round, expected_state)),
        )
    }

    fn commit_inner(
        env: Env,
        challenger: Address,
        asset: Asset,
        commitment: BytesN<32>,
        expected: Option<(u64, State)>,
    ) -> u64 {
        challenger.require_auth();
        let cfg = config_for_write(&env);
        let mut a = activity(&env, &asset);
        prune(&env, &cfg, &mut a);
        let amount = bond(&env, &cfg, &a);
        let guard = GuardClient::new(&env, &cfg.guard);
        let stored = guard.status(&asset);
        if expected.is_some_and(|round| round != (stored.timestamp, stored.state)) {
            panic_with_error!(&env, Error::RoundChanged);
        }
        let live_at_commit = guard.evaluate(&asset).state;
        transfer(
            &env,
            &cfg,
            &challenger,
            &env.current_contract_address(),
            amount,
        );
        let store = env.storage().instance();
        let id = store.get::<_, u64>(&Key::LastId).unwrap_or(0) + 1;
        store.set(&Key::LastId, &id);
        a.pending += 1;
        save(&env, Key::Activity(asset.clone()), &a);
        save(
            &env,
            Key::Record(id),
            &Record {
                challenger: challenger.clone(),
                asset: asset.clone(),
                commitment: commitment.clone(),
                bond: amount,
                committed_at: env.ledger().timestamp(),
                ledger: env.ledger().sequence(),
                stored_at_commit: stored.state,
                round_at_commit: stored.timestamp,
                live_at_commit,
                corrected_round: None,
                phase: Phase::Committed,
                claim: Disclosure::Hidden,
                revealed_at: 0,
                disputer: None,
                caution: false,
            },
        );
        events::Commit {
            id,
            asset,
            challenger,
            bond: amount,
            commitment,
        }
        .publish(&env);
        id
    }

    /// SHA-256 of ScVal XDR(asset) || ScVal XDR(claim) || 32 raw salt bytes || ScVal XDR(challenger).
    pub fn commitment_of(
        env: Env,
        asset: Asset,
        claim: Claim,
        salt: BytesN<32>,
        challenger: Address,
    ) -> BytesN<32> {
        let mut bytes = asset.to_xdr(&env);
        bytes.append(&claim.to_xdr(&env));
        bytes.extend_from_array(&salt.to_array());
        bytes.append(&challenger.to_xdr(&env));
        env.crypto().sha256(&bytes).into()
    }

    pub fn reveal(env: Env, id: u64, claim: Claim, salt: BytesN<32>) {
        let mut r = Self::get(env.clone(), id);
        require_phase(&env, &r, Phase::Committed);
        r.challenger.require_auth();
        let cfg = config_for_write(&env);
        let now = env.ledger().timestamp();
        if now - r.committed_at > cfg.reveal_max_secs {
            panic_with_error!(&env, Error::TooLate);
        }
        if env.ledger().sequence() - r.ledger < cfg.reveal_min_ledgers {
            panic_with_error!(&env, Error::TooEarly);
        }
        if Self::commitment_of(
            env.clone(),
            r.asset.clone(),
            claim.clone(),
            salt,
            r.challenger.clone(),
        ) != r.commitment
        {
            panic_with_error!(&env, Error::BadCommitment);
        }
        r.claim = Disclosure::Revealed(claim.clone());
        r.revealed_at = now;
        events::Reveal {
            id,
            claim: claim.clone(),
        }
        .publish(&env);
        let guard = GuardClient::new(&env, &cfg.guard);
        match claim {
            Claim::LiveStateMismatch => {
                let stored = guard.status(&r.asset);
                let live = guard.evaluate(&r.asset).state;
                let outcome = if stricter(live, stored.state) {
                    r.corrected_round = Some(stored.timestamp);
                    guard.refresh(&r.asset);
                    Phase::Accepted
                } else if stricter(stored.state, r.stored_at_commit)
                    || stricter(r.live_at_commit, r.stored_at_commit)
                {
                    Phase::Refunded
                } else {
                    Phase::Rejected
                };
                settle(&env, &cfg, id, r, outcome);
            }
            Claim::Evidence(e) => {
                if ![
                    "ThinMarket",
                    "FalseSnapshot",
                    "WashTrading",
                    "NavMisreport",
                    "KeyCompromise",
                ]
                .iter()
                .any(|k| e.kind == Symbol::new(&env, k))
                {
                    panic_with_error!(&env, Error::InvalidKind);
                }
                r.phase = Phase::Open;
                reserve_evidence(&env, &r.asset, &e, id);
                r.caution = set_flag(&env, &cfg, id, &r.asset, true);
                let mut a = activity(&env, &r.asset);
                a.pending -= 1;
                a.open += 1;
                if r.caution {
                    a.flagged += 1;
                }
                save(&env, Key::Activity(r.asset.clone()), &a);
                save(&env, Key::Record(id), &r);
            }
        }
    }

    pub fn expire(env: Env, id: u64) {
        let r = Self::get(env.clone(), id);
        require_phase(&env, &r, Phase::Committed);
        let cfg = config_for_write(&env);
        if env.ledger().timestamp() - r.committed_at <= cfg.reveal_max_secs {
            panic_with_error!(&env, Error::TooEarly);
        }
        settle(&env, &cfg, id, r, Phase::Expired);
    }

    pub fn dispute(env: Env, id: u64, disputer: Address) {
        let mut r = Self::get(env.clone(), id);
        require_phase(&env, &r, Phase::Open);
        disputer.require_auth();
        let cfg = config_for_write(&env);
        if env.ledger().timestamp() - r.revealed_at >= cfg.dispute_window_secs {
            panic_with_error!(&env, Error::TooLate);
        }
        transfer(
            &env,
            &cfg,
            &disputer,
            &env.current_contract_address(),
            r.bond,
        );
        r.disputer = Some(disputer.clone());
        r.phase = Phase::Disputed;
        save(&env, Key::Record(id), &r);
        events::Dispute { id, disputer }.publish(&env);
    }

    pub fn resolve(env: Env, id: u64, challenger_wins: bool) {
        let r = Self::get(env.clone(), id);
        require_phase(&env, &r, Phase::Disputed);
        let cfg = config_for_write(&env);
        cfg.arbiter.require_auth();
        if resolution_due(&env, &cfg, &r) {
            panic_with_error!(&env, Error::TooLate);
        }
        events::Resolve {
            id,
            challenger_wins,
        }
        .publish(&env);
        settle(
            &env,
            &cfg,
            id,
            r,
            if challenger_wins {
                Phase::Accepted
            } else {
                Phase::Rejected
            },
        );
    }

    pub fn resolve_timeout(env: Env, id: u64) {
        let r = Self::get(env.clone(), id);
        require_phase(&env, &r, Phase::Disputed);
        let cfg = config_for_write(&env);
        if !resolution_due(&env, &cfg, &r) {
            panic_with_error!(&env, Error::TooEarly);
        }
        settle(&env, &cfg, id, r, Phase::Refunded);
    }

    pub fn finalize(env: Env, id: u64) {
        let r = Self::get(env.clone(), id);
        require_phase(&env, &r, Phase::Open);
        let cfg = config_for_write(&env);
        if env.ledger().timestamp() - r.revealed_at < cfg.dispute_window_secs {
            panic_with_error!(&env, Error::TooEarly);
        }
        settle(&env, &cfg, id, r, Phase::Accepted);
    }

    pub fn expire_caution(env: Env, id: u64) {
        let mut r = Self::get(env.clone(), id);
        if !r.caution {
            panic_with_error!(&env, Error::WrongPhase);
        }
        let cfg = config_for_write(&env);
        if env.ledger().timestamp() - r.revealed_at < cfg.max_caution_secs {
            panic_with_error!(&env, Error::TooEarly);
        }
        let mut a = activity(&env, &r.asset);
        clear_caution(&env, &cfg, id, &mut r, &mut a);
        save(&env, Key::Activity(r.asset.clone()), &a);
        save(&env, Key::Record(id), &r);
        events::CautionExpired { id }.publish(&env);
    }
}
