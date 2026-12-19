#![no_std]

mod oracle;

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, Env, Symbol, I256,
};

const BPS: u32 = 10_000;

#[contracttype]
#[derive(Clone)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Copy, Eq, PartialEq)]
pub enum OracleKind {
    Guard,
    Sep40Only,
}

#[contracttype]
#[derive(Clone)]
pub struct PerpSpec {
    pub oracle: Address,
    pub oracle_kind: OracleKind,
    pub asset: Asset,
    pub collateral: Address,
    pub max_leverage_bps: u32,
    pub maintenance_margin_bps: u32,
    pub liquidation_fee_bps: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct Market {
    pub spec: PerpSpec,
    pub vault: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Position {
    pub is_long: bool,
    pub collateral: i128,
    pub size: i128,
    pub entry: i128,
}

#[contracttype]
enum Key {
    Admin,
    Count,
    Market(u64),
    Position(u64, Address),
    Locked(Address),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    NotAdmin = 1,
    InvalidSpec = 2,
    UnknownMarket = 3,
    InvalidAmount = 4,
    PositionExists = 5,
    NoPosition = 6,
    MissingPrice = 7,
    OraclePaused = 8,
    Healthy = 9,
    InsufficientVault = 10,
    PayoutBelowMinimum = 11,
}

// A top-level contract error rolls back the pause event.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Liquidation {
    Paid(i128),
    Err(LiquidationError),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum LiquidationError {
    OraclePaused,
}

#[contractevent]
pub struct OraclePaused {
    #[topic]
    pub id: u64,
    #[topic]
    pub user: Address,
    pub keeper: Address,
}

#[contractevent]
pub struct ProfitShortfall {
    #[topic]
    pub id: u64,
    #[topic]
    pub user: Address,
    pub unpaid: I256,
}

fn require_admin(env: &Env, admin: &Address) {
    admin.require_auth();
    let stored: Address = env.storage().instance().get(&Key::Admin).unwrap();
    if admin != &stored {
        panic_with_error!(env, Error::NotAdmin);
    }
}

fn extend_ttl(env: &Env, keys: &[Key]) {
    const THRESHOLD: u32 = 30 * 17_280;
    const TARGET: u32 = 60 * 17_280;
    env.storage().instance().extend_ttl(THRESHOLD, TARGET);
    for key in keys {
        env.storage()
            .persistent()
            .extend_ttl(key, THRESHOLD, TARGET);
    }
}

fn save_market(env: &Env, id: u64, market: &Market) {
    env.storage().persistent().set(&Key::Market(id), market);
    extend_ttl(env, &[Key::Market(id)]);
}

// Markets sharing a token also share one contract balance.
fn locked(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&Key::Locked(token.clone()))
        .unwrap_or(0)
}

fn adjust_locked(env: &Env, token: &Address, delta: i128) {
    let key = Key::Locked(token.clone());
    env.storage()
        .persistent()
        .set(&key, &(locked(env, token) + delta));
    extend_ttl(env, &[key]);
}

fn available(env: &Env, market: &Market) -> i128 {
    let token = &market.spec.collateral;
    let balance = token::Client::new(env, token).balance(&env.current_contract_address());
    market.vault.min((balance - locked(env, token)).max(0))
}

fn wide(env: &Env, value: i128) -> I256 {
    I256::from_i128(env, value)
}

fn bps(env: &Env, value: &I256, rate: u32) -> I256 {
    value.mul(&wide(env, rate.into()))
}

fn settle(
    env: &Env,
    id: u64,
    mut market: Market,
    user: Address,
    mark: i128,
    keeper: Option<Address>,
    min_payout: i128,
) -> (i128, i128) {
    let key = Key::Position(id, user.clone());
    let pos: Position = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| panic_with_error!(env, Error::NoPosition));
    // Size is entry notional in collateral units. Price scales cancel.
    let size = wide(env, pos.size);
    let change = size
        .mul(&wide(env, mark - pos.entry))
        .div(&wide(env, pos.entry));
    let margin = wide(env, pos.collateral);
    let equity = if pos.is_long {
        margin.add(&change)
    } else {
        margin.sub(&change)
    };
    // Cap profit before narrowing to token units, even for extreme price moves.
    let equity = if equity > margin {
        // A profitable position that met maintenance at entry is still healthy.
        if keeper.is_some() {
            panic_with_error!(env, Error::Healthy);
        }
        let limit = margin.add(&wide(env, available(env, &market)));
        if equity > limit {
            ProfitShortfall {
                id,
                user: user.clone(),
                unpaid: equity.sub(&limit),
            }
            .publish(env);
        }
        equity.min(limit)
    } else {
        equity.max(wide(env, 0))
    }
    .to_i128()
    .unwrap();
    if equity < min_payout {
        panic_with_error!(env, Error::PayoutBelowMinimum);
    }
    let mut fee = 0;
    if let Some(keeper) = keeper {
        if equity > 0 {
            let notional = size.add(&change);
            if bps(env, &wide(env, equity), BPS)
                >= bps(env, &notional, market.spec.maintenance_margin_bps)
            {
                panic_with_error!(env, Error::Healthy);
            }
            fee = bps(env, &notional, market.spec.liquidation_fee_bps)
                .div(&wide(env, BPS.into()))
                .min(wide(env, equity))
                .to_i128()
                .unwrap();
            if fee > 0 {
                token::Client::new(env, &market.spec.collateral).transfer(
                    &env.current_contract_address(),
                    &keeper,
                    &fee,
                );
            }
        }
    }
    market.vault -= equity - pos.collateral;
    adjust_locked(env, &market.spec.collateral, -pos.collateral);
    env.storage().persistent().remove(&key);
    save_market(env, id, &market);
    let payout = equity - fee;
    if payout > 0 {
        token::Client::new(env, &market.spec.collateral).transfer(
            &env.current_contract_address(),
            &user,
            &payout,
        );
    }
    (payout, fee)
}

#[contract]
pub struct PerpLite;

#[contractimpl]
impl PerpLite {
    pub fn __constructor(env: Env, admin: Address) {
        admin.require_auth();
        env.storage().instance().set(&Key::Admin, &admin);
        extend_ttl(&env, &[]);
    }

    pub fn create_market(env: Env, admin: Address, spec: PerpSpec) -> u64 {
        require_admin(&env, &admin);
        if spec.max_leverage_bps < BPS
            || !(1..=BPS).contains(&spec.maintenance_margin_bps)
            || spec.liquidation_fee_bps > BPS
        {
            panic_with_error!(&env, Error::InvalidSpec);
        }
        let instance = env.storage().instance();
        let id = instance.get::<_, u64>(&Key::Count).unwrap_or(0) + 1;
        instance.set(&Key::Count, &id);
        save_market(&env, id, &Market { spec, vault: 0 });
        id
    }

    pub fn market(env: Env, id: u64) -> Market {
        env.storage()
            .persistent()
            .get(&Key::Market(id))
            .unwrap_or_else(|| panic_with_error!(&env, Error::UnknownMarket))
    }

    pub fn position(env: Env, id: u64, user: Address) -> Option<Position> {
        env.storage().persistent().get(&Key::Position(id, user))
    }

    pub fn deposit(env: Env, admin: Address, id: u64, amount: i128) {
        require_admin(&env, &admin);
        let mut market = Self::market(env.clone(), id);
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        token::Client::new(&env, &market.spec.collateral).transfer(
            &admin,
            &env.current_contract_address(),
            &amount,
        );
        market.vault += amount;
        save_market(&env, id, &market);
    }

    pub fn withdraw(env: Env, admin: Address, id: u64, amount: i128) {
        require_admin(&env, &admin);
        let mut market = Self::market(env.clone(), id);
        if amount <= 0 || amount > available(&env, &market) {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        market.vault -= amount;
        save_market(&env, id, &market);
        token::Client::new(&env, &market.spec.collateral).transfer(
            &env.current_contract_address(),
            &admin,
            &amount,
        );
    }

    pub fn open(env: Env, user: Address, id: u64, is_long: bool, collateral: i128, size: i128) {
        user.require_auth();
        let market = Self::market(env.clone(), id);
        let key = Key::Position(id, user.clone());
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, Error::PositionExists);
        }
        let spec = &market.spec;
        if collateral <= 0
            || size <= 0
            || bps(&env, &wide(&env, size), BPS)
                > bps(&env, &wide(&env, collateral), spec.max_leverage_bps)
            || bps(&env, &wide(&env, collateral), BPS)
                < bps(&env, &wide(&env, size), spec.maintenance_margin_bps)
        {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let entry = oracle::mark(&env, spec, false).unwrap_or_else(|e| panic_with_error!(&env, e));
        token::Client::new(&env, &spec.collateral).transfer(
            &user,
            &env.current_contract_address(),
            &collateral,
        );
        adjust_locked(&env, &spec.collateral, collateral);
        env.storage().persistent().set(
            &key,
            &Position {
                is_long,
                collateral,
                size,
                entry,
            },
        );
        extend_ttl(&env, &[Key::Market(id), key]);
    }

    pub fn close(env: Env, user: Address, id: u64, min_payout: i128) -> i128 {
        user.require_auth();
        let market = Self::market(env.clone(), id);
        let mark =
            oracle::mark(&env, &market.spec, true).unwrap_or_else(|e| panic_with_error!(&env, e));
        settle(&env, id, market, user, mark, None, min_payout).0
    }

    pub fn liquidate(env: Env, keeper: Address, id: u64, user: Address) -> Liquidation {
        keeper.require_auth();
        let market = Self::market(env.clone(), id);
        let mark = match oracle::mark(&env, &market.spec, false) {
            Ok(mark) => mark,
            Err(Error::OraclePaused) => {
                OraclePaused { id, user, keeper }.publish(&env);
                return Liquidation::Err(LiquidationError::OraclePaused);
            }
            Err(e) => panic_with_error!(&env, e),
        };
        Liquidation::Paid(settle(&env, id, market, user, mark, Some(keeper), 0).1)
    }
}

#[cfg(test)]
mod test;
