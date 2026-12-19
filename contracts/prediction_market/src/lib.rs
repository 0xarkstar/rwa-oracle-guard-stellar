#![no_std]

pub mod events;
mod oracle;

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, Address, Env,
    String, Symbol, I256,
};

// Leave one bucket of margin in the guard's 64-bucket HISTORY.
const GUARD_CUTOFF_BUCKETS: u64 = 64 - 1;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OracleKind {
    Sep40Only,
    Guard,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Condition {
    PriceAbove(i128),
    PriceBelow(i128),
}

#[contracttype]
#[derive(Clone)]
pub struct MarketSpec {
    pub oracle: Address,
    pub oracle_kind: OracleKind,
    pub asset: Asset,
    pub condition: Condition,
    pub collateral: Address,
    pub close_ts: u64,
    pub expiry_ts: u64,
    pub settle_window_secs: u64,
    pub max_defer_secs: u64,
    pub question: String,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Side {
    Yes,
    No,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Reason {
    Guard(u32),
    MissingPrice,
    MissingStatus,
    WrongBucket,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Open,
    Deferred(Reason),
    Settled(Side, i128),
    Void,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Stakes {
    pub yes: i128,
    pub no: i128,
}

impl Stakes {
    fn add(&mut self, side: Side, amount: i128) {
        match side {
            Side::Yes => self.yes += amount,
            Side::No => self.no += amount,
        }
    }

    fn get(&self, side: Side) -> i128 {
        match side {
            Side::Yes => self.yes,
            Side::No => self.no,
        }
    }

    fn total(&self) -> i128 {
        self.yes + self.no
    }
}

#[contracttype]
#[derive(Clone, Default)]
pub struct Position {
    pub stakes: Stakes,
    pub claimed: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct Market {
    pub spec: MarketSpec,
    pub resolution: u64,
    pub pools: Stakes,
    pub status: Status,
}

#[contracttype]
enum Key {
    Admin,
    Count,
    Market(u64),
    Position(u64, Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    InvalidSpec = 1,
    UnknownMarket = 2,
    Closed = 3,
    InvalidAmount = 4,
    TooEarly = 5,
    Finalized = 6,
    NotFinal = 7,
    AlreadyClaimed = 8,
    NoPayout = 9,
}

fn extend_ttl(env: &Env, keys: &[Key]) {
    const THRESHOLD: u32 = 30 * 17_280;
    const TARGET: u32 = 60 * 17_280;
    env.storage().instance().extend_ttl(THRESHOLD, TARGET);
    let store = env.storage().persistent();
    for key in keys {
        store.extend_ttl(key, THRESHOLD, TARGET);
    }
}

fn is_contract(address: &Address) -> bool {
    address.to_string().to_bytes().first() == Some(b'C')
}

fn payout(env: &Env, market: &Market, stakes: Stakes) -> i128 {
    match market.status {
        Status::Settled(side, _) if market.pools.get(side) > 0 => {
            // Multiply before dividing, with space for two full i128 amounts.
            I256::from_i128(env, stakes.get(side))
                .mul(&I256::from_i128(env, market.pools.total()))
                .div(&I256::from_i128(env, market.pools.get(side)))
                .to_i128()
                .unwrap()
        }
        Status::Settled(..) | Status::Void => stakes.total(),
        _ => panic_with_error!(env, Error::NotFinal),
    }
}

#[contract]
pub struct PredictionMarket;

#[contractimpl]
impl PredictionMarket {
    pub fn __constructor(env: Env, admin: Address) {
        admin.require_auth();
        env.storage().instance().set(&Key::Admin, &admin);
        extend_ttl(&env, &[]);
    }

    pub fn create_market(env: Env, creator: Address, spec: MarketSpec) -> u64 {
        creator.require_auth();
        if spec.close_ts <= env.ledger().timestamp()
            || spec.max_defer_secs > 7 * 86_400
            || spec.settle_window_secs > spec.max_defer_secs
            || spec.expiry_ts.checked_add(spec.max_defer_secs).is_none()
            || !is_contract(&spec.oracle)
            || !is_contract(&spec.collateral)
            || matches!(&spec.asset, Asset::Stellar(a) if !is_contract(a))
        {
            panic_with_error!(&env, Error::InvalidSpec);
        }
        let resolution = oracle::resolution(&env, &spec)
            .unwrap_or_else(|| panic_with_error!(&env, Error::InvalidSpec));
        if spec.close_ts >= spec.expiry_ts - spec.expiry_ts % resolution
            || spec.settle_window_secs > 32 * resolution
            || (spec.oracle_kind == OracleKind::Guard
                && (spec.settle_window_secs < resolution
                    || spec.max_defer_secs >= GUARD_CUTOFF_BUCKETS * resolution))
        {
            panic_with_error!(&env, Error::InvalidSpec);
        }
        let instance = env.storage().instance();
        let id = instance.get::<_, u64>(&Key::Count).unwrap_or(0) + 1;
        instance.set(&Key::Count, &id);
        let market = Market {
            spec: spec.clone(),
            resolution,
            pools: Stakes::default(),
            status: Status::Open,
        };
        env.storage().persistent().set(&Key::Market(id), &market);
        extend_ttl(&env, &[Key::Market(id)]);
        events::Created { id, creator, spec }.publish(&env);
        id
    }

    pub fn market(env: Env, id: u64) -> Market {
        env.storage()
            .persistent()
            .get(&Key::Market(id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::UnknownMarket))
    }

    pub fn pools(env: Env, id: u64) -> Stakes {
        Self::market(env, id).pools
    }

    pub fn position(env: Env, id: u64, user: Address) -> Position {
        env.storage()
            .persistent()
            .get(&Key::Position(id, user))
            .unwrap_or_default()
    }

    pub fn bet(env: Env, user: Address, id: u64, side: Side, amount: i128) {
        user.require_auth();
        let mut market = Self::market(env.clone(), id);
        if env.ledger().timestamp() >= market.spec.close_ts {
            panic_with_error!(&env, Error::Closed);
        }
        if amount <= 0 || market.pools.total().checked_add(amount).is_none() {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let mut position = Self::position(env.clone(), id, user.clone());
        token::Client::new(&env, &market.spec.collateral).transfer(
            &user,
            &env.current_contract_address(),
            &amount,
        );
        market.pools.add(side, amount);
        position.stakes.add(side, amount);
        let store = env.storage().persistent();
        store.set(&Key::Market(id), &market);
        store.set(&Key::Position(id, user.clone()), &position);
        extend_ttl(&env, &[Key::Market(id), Key::Position(id, user.clone())]);
        events::Bet {
            id,
            user,
            side,
            amount,
        }
        .publish(&env);
    }

    pub fn settle(env: Env, id: u64) -> Status {
        let mut market = Self::market(env.clone(), id);
        if matches!(market.status, Status::Settled(..) | Status::Void) {
            panic_with_error!(&env, Error::Finalized);
        }
        let now = env.ledger().timestamp();
        if now < market.spec.expiry_ts {
            panic_with_error!(&env, Error::TooEarly);
        }
        let spec = &market.spec;
        let elapsed = now - spec.expiry_ts;
        let expired = match spec.oracle_kind {
            OracleKind::Sep40Only => elapsed > spec.max_defer_secs,
            OracleKind::Guard => {
                let start = spec.expiry_ts - spec.expiry_ts % market.resolution;
                now - start >= GUARD_CUTOFF_BUCKETS * market.resolution
            }
        };
        let void_if_missing =
            spec.oracle_kind == OracleKind::Guard && elapsed >= spec.max_defer_secs;
        market.status = if expired {
            events::Voided { id }.publish(&env);
            Status::Void
        } else {
            match oracle::outcome(&env, &market) {
                Ok((outcome, price)) => {
                    events::Settled { id, outcome, price }.publish(&env);
                    Status::Settled(outcome, price)
                }
                Err(Reason::MissingPrice | Reason::Guard(_)) if void_if_missing => {
                    events::Voided { id }.publish(&env);
                    Status::Void
                }
                Err(reason) => {
                    events::Deferred { id, reason }.publish(&env);
                    Status::Deferred(reason)
                }
            }
        };
        env.storage().persistent().set(&Key::Market(id), &market);
        extend_ttl(&env, &[Key::Market(id)]);
        market.status
    }

    pub fn claim(env: Env, user: Address, id: u64) -> i128 {
        user.require_auth();
        let market = Self::market(env.clone(), id);
        let mut position = Self::position(env.clone(), id, user.clone());
        if position.claimed {
            panic_with_error!(&env, Error::AlreadyClaimed);
        }
        let amount = payout(&env, &market, position.stakes);
        if amount == 0 {
            panic_with_error!(&env, Error::NoPayout);
        }
        position.claimed = true;
        env.storage()
            .persistent()
            .set(&Key::Position(id, user.clone()), &position);
        extend_ttl(&env, &[Key::Market(id), Key::Position(id, user.clone())]);
        token::Client::new(&env, &market.spec.collateral).transfer(
            &env.current_contract_address(),
            &user,
            &amount,
        );
        events::Claimed { id, user, amount }.publish(&env);
        amount
    }
}

#[cfg(test)]
mod test;
