#![no_std]

mod oracle;

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, Address, Env,
    Symbol,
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
#[derive(Clone)]
pub struct CallSpec {
    pub oracle: Address,
    pub oracle_kind: OracleKind,
    pub asset: Asset,
    pub strike: i128,
    pub expiry_ts: u64,
    pub collateral: Address,
    pub premium_per_unit: i128,
    pub cap: i128,
    pub capacity: i128,
    pub settle_window_secs: u64,
    pub max_defer_secs: u64,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Open,
    Deferred,
    Settled(i128),
    Void,
}

#[contracttype]
#[derive(Clone)]
pub struct Series {
    pub spec: CallSpec,
    pub resolution: u64,
    pub multiplier: i128,
    pub divisor: i128,
    pub sold: i128,
    pub status: Status,
    pub reclaimed: bool,
}

impl Series {
    fn expiry_bucket(&self) -> u64 {
        self.spec.expiry_ts - self.spec.expiry_ts % self.resolution
    }

    fn payout_per_unit(&self, env: &Env) -> i128 {
        match self.status {
            Status::Settled(price) => {
                let intrinsic = (price - self.spec.strike).max(0);
                // Any product above i128::MAX also exceeds the cap. At most
                // one of multiplier and divisor differs from one.
                (intrinsic.saturating_mul(self.multiplier) / self.divisor).min(self.spec.cap)
            }
            Status::Void => self.spec.premium_per_unit,
            _ => panic_with_error!(env, Error::NotFinal),
        }
    }
}

#[contracttype]
enum Key {
    Admin,
    Count,
    Series(u64),
    Units(u64, Address),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    Unauthorized = 1,
    InvalidSpec = 2,
    UnknownSeries = 3,
    Closed = 4,
    InvalidUnits = 5,
    TooEarly = 6,
    Finalized = 7,
    NotFinal = 8,
    NoUnits = 9,
    AlreadyReclaimed = 10,
}

fn require_admin(env: &Env, admin: &Address) {
    admin.require_auth();
    let stored: Address = env.storage().instance().get(&Key::Admin).unwrap();
    if admin != &stored {
        panic_with_error!(env, Error::Unauthorized);
    }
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

#[contract]
pub struct OptionLite;

#[contractimpl]
impl OptionLite {
    pub fn __constructor(env: Env, admin: Address) {
        admin.require_auth();
        env.storage().instance().set(&Key::Admin, &admin);
        extend_ttl(&env, &[]);
    }

    pub fn create_series(env: Env, admin: Address, spec: CallSpec) -> u64 {
        require_admin(&env, &admin);
        if spec.strike <= 0
            || spec.premium_per_unit <= 0
            || spec.capacity <= 0
            || spec.cap <= 0
            || spec
                .cap
                .checked_add(spec.premium_per_unit)
                .and_then(|total| total.checked_mul(spec.capacity))
                .is_none()
            || spec.max_defer_secs > 7 * 86_400
            || spec.settle_window_secs > spec.max_defer_secs
            || spec.expiry_ts.checked_add(spec.max_defer_secs).is_none()
            || !is_contract(&spec.oracle)
            || !is_contract(&spec.collateral)
            || matches!(&spec.asset, Asset::Stellar(a) if !is_contract(a))
        {
            panic_with_error!(&env, Error::InvalidSpec);
        }
        let (resolution, decimals) = oracle::metadata(&env, &spec)
            .unwrap_or_else(|| panic_with_error!(&env, Error::InvalidSpec));
        if env.ledger().timestamp() >= spec.expiry_ts - spec.expiry_ts % resolution
            || spec.settle_window_secs > 32 * resolution
            || (spec.oracle_kind == OracleKind::Guard
                && (spec.settle_window_secs < resolution
                    || spec.max_defer_secs >= GUARD_CUTOFF_BUCKETS * resolution))
        {
            panic_with_error!(&env, Error::InvalidSpec);
        }
        let token = token::Client::new(&env, &spec.collateral);
        let token_decimals = token.decimals();
        let scale = 10_i128
            .checked_pow(decimals.abs_diff(token_decimals))
            .unwrap_or_else(|| panic_with_error!(&env, Error::InvalidSpec));
        let (multiplier, divisor) = if token_decimals > decimals {
            (scale, 1)
        } else {
            (1, scale)
        };
        token.transfer(
            &admin,
            &env.current_contract_address(),
            &(spec.capacity * spec.cap),
        );
        let instance = env.storage().instance();
        let id = instance.get::<_, u64>(&Key::Count).unwrap_or(0) + 1;
        instance.set(&Key::Count, &id);
        let series = Series {
            spec,
            resolution,
            multiplier,
            divisor,
            sold: 0,
            status: Status::Open,
            reclaimed: false,
        };
        env.storage().persistent().set(&Key::Series(id), &series);
        extend_ttl(&env, &[Key::Series(id)]);
        id
    }

    pub fn series(env: Env, id: u64) -> Series {
        env.storage()
            .persistent()
            .get(&Key::Series(id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::UnknownSeries))
    }

    pub fn buy(env: Env, user: Address, id: u64, units: i128) {
        user.require_auth();
        let mut series = Self::series(env.clone(), id);
        // The expiry price can already be visible at the start of its bucket.
        if env.ledger().timestamp() >= series.expiry_bucket() {
            panic_with_error!(&env, Error::Closed);
        }
        if units <= 0 || units > series.spec.capacity - series.sold {
            panic_with_error!(&env, Error::InvalidUnits);
        }
        token::Client::new(&env, &series.spec.collateral).transfer(
            &user,
            &env.current_contract_address(),
            &(units * series.spec.premium_per_unit),
        );
        series.sold += units;
        let store = env.storage().persistent();
        let key = Key::Units(id, user);
        let held = store.get::<_, i128>(&key).unwrap_or(0);
        store.set(&key, &(held + units));
        store.set(&Key::Series(id), &series);
        extend_ttl(&env, &[Key::Series(id), key]);
    }

    pub fn settle(env: Env, id: u64) -> Status {
        let mut series = Self::series(env.clone(), id);
        if matches!(series.status, Status::Settled(_) | Status::Void) {
            panic_with_error!(&env, Error::Finalized);
        }
        let now = env.ledger().timestamp();
        let spec = &series.spec;
        if now < spec.expiry_ts {
            panic_with_error!(&env, Error::TooEarly);
        }
        let elapsed = now - spec.expiry_ts;
        let expired = match spec.oracle_kind {
            OracleKind::Sep40Only => elapsed > spec.max_defer_secs,
            OracleKind::Guard => {
                now - series.expiry_bucket() >= GUARD_CUTOFF_BUCKETS * series.resolution
            }
        };
        let void_if_missing =
            spec.oracle_kind == OracleKind::Guard && elapsed >= spec.max_defer_secs;
        series.status = if expired {
            Status::Void
        } else {
            match oracle::settlement_price(&env, &series) {
                Ok(Some(price)) => Status::Settled(price),
                Ok(None) if void_if_missing => Status::Void,
                _ => Status::Deferred,
            }
        };
        env.storage().persistent().set(&Key::Series(id), &series);
        extend_ttl(&env, &[Key::Series(id)]);
        series.status
    }

    pub fn exercise(env: Env, user: Address, id: u64) -> i128 {
        user.require_auth();
        let series = Self::series(env.clone(), id);
        let key = Key::Units(id, user.clone());
        let store = env.storage().persistent();
        let units: i128 = store
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoUnits));
        let amount = units * series.payout_per_unit(&env);
        store.remove(&key);
        extend_ttl(&env, &[Key::Series(id)]);
        if amount > 0 {
            token::Client::new(&env, &series.spec.collateral).transfer(
                &env.current_contract_address(),
                &user,
                &amount,
            );
        }
        amount
    }

    pub fn reclaim(env: Env, admin: Address, id: u64) -> i128 {
        require_admin(&env, &admin);
        let mut series = Self::series(env.clone(), id);
        if series.reclaimed {
            panic_with_error!(&env, Error::AlreadyReclaimed);
        }
        let spec = &series.spec;
        // Reserve all sold units, including any already paid, so exercise
        // and reclaim can happen in either order.
        let amount = spec.cap * spec.capacity + spec.premium_per_unit * series.sold
            - series.payout_per_unit(&env) * series.sold;
        series.reclaimed = true;
        env.storage().persistent().set(&Key::Series(id), &series);
        extend_ttl(&env, &[Key::Series(id)]);
        token::Client::new(&env, &spec.collateral).transfer(
            &env.current_contract_address(),
            &admin,
            &amount,
        );
        amount
    }
}

#[cfg(test)]
mod test;
