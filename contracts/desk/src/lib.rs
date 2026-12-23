#![no_std]
//! One call that makes the market price, the issuer's value or both false and asks three real
//! Blend pools for the same loan. The pools differ only in what their oracle reads: the market,
//! the value, or both compared by the guard. Everything is put back before the call ends.

mod loan;
mod prices;
#[cfg(test)]
mod test;
mod wire;

use loan::Book;
use prices::Mirrored;
use wire::{GuardClient, GuardReport, PoolClient, Request};
pub use wire::{PriceData, State};

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    symbol_short,
    token::TokenClient,
    vec,
    xdr::ScErrorType,
    Address, Env, IntoVal, Vec,
};

/// Prices have 14 decimals, token amounts 7.
const SCALE: i128 = 100_000_000_000_000;
/// USD 1,000 per dUSTRY.
pub const MAX_PRICE: i128 = 1_000 * SCALE;
/// 100 dUSTRY per account.
pub const CLAIM: i128 = 1_000_000_000;
/// 1 dUSD per account. Interest makes a debt larger than the loan, so a borrower needs a little
/// more than the loan to pay it back.
pub const CLAIM_CHANGE: i128 = 10_000_000;

// RequestType in blend-contracts-v2, pool/src/pool/actions.rs.
const SUPPLY_COLLATERAL: u32 = 2;
const BORROW: u32 = 4;
const REPAY: u32 = 5;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    /// The price is not between 1 unit and `MAX_PRICE`.
    InvalidPrice = 1,
    /// A mirror had no usable price when the desk was deployed.
    NoMirror = 2,
    /// Attacks on the value came faster than one publication per second for an hour. Wait a few
    /// seconds.
    NoRoom = 3,
    /// This account had its claim.
    AlreadyClaimed = 4,
    /// A contract asked for a claim. It could create any number of others that ask too.
    OnlyAccounts = 5,
    /// The guard would keep something of this false price, so the attack does not take place.
    NotRestored = 6,
}

/// What the attacker makes false.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Target {
    Market,
    Value,
    Both,
}

#[contracttype]
#[derive(Clone)]
pub struct Parts {
    /// Both answer SEP-40 `lastprice(Other("USTRY"))` with 14 decimals.
    pub market_mirror: Address,
    pub value_mirror: Address,
    /// The two market feeds that both guards read.
    pub feed_a: Address,
    pub feed_b: Address,
    /// The oracle of `value_pool`: the published value and nothing else.
    pub value_feed: Address,
    /// The oracle of `market_pool`: a guard that compares the two feeds with each other only.
    pub market_guard: Address,
    /// The same guard, which also knows the issuer's value.
    pub both_guard: Address,
    /// The oracle of `both_pool`: `both_guard` or a contract that reads it.
    pub both_oracle: Address,
    pub market_pool: Address,
    pub value_pool: Address,
    pub both_pool: Address,
    pub collateral: Address,
    pub loan: Address,
}

#[contracttype]
enum Key {
    Parts,
    /// The desk's collateral per pool in the pool's own shares. It never changes: only the desk
    /// can touch its position, and no debt outlives a call.
    Shares,
    Held,
    Claimed(Address),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardAnswer {
    pub state: State,
    pub reasons: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolAnswer {
    /// What the pool's oracle served. None if it gave no price.
    pub price: Option<i128>,
    /// The loan the pool paid out, or 0.
    pub paid: i128,
    /// Blend's error number, or 0 if the pool stopped without one, as it does without a price.
    pub refusal: Option<u32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Loan {
    pub asked: i128,
    /// The same as in `PoolAnswer`.
    pub paid: i128,
    pub refusal: Option<u32>,
}

/// Prices have 14 decimals, amounts of dUSTRY and dUSD 7.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Outcome {
    pub target: Target,
    pub attack_price: i128,
    /// The mirrored market price and the time its source gave it.
    pub market: PriceData,
    /// The mirrored issuer's value and the time its source gave it.
    pub value: PriceData,
    /// How old `market` is.
    pub market_age_secs: u64,
    /// The desk's dUSTRY in each pool, the smallest of the three.
    pub collateral: i128,
    /// The largest loan that the higher of the two honest prices allows.
    pub honest_limit: i128,
    /// What `collateral` is really worth in dUSD: at the fallen market price if the target is the
    /// market and the price is below the value, else at the mirrored one.
    pub market_worth: i128,
    /// The loan asked of every pool: above `honest_limit`, or in such a fall the most that the
    /// published value allows.
    pub asked: i128,
    pub market_pool: PoolAnswer,
    pub value_pool: PoolAnswer,
    pub both_pool: PoolAnswer,
    /// What the two guards reported meanwhile.
    pub market_guard: GuardAnswer,
    pub both_guard: GuardAnswer,
    /// What `both_pool` did, still during the attack, with a loan that the lower honest price
    /// allows, or the pool's own price if that is lower still. In a fall that is the fallen price.
    pub honest_loan: Loan,
    pub timestamp: u64,
}

#[contractevent(data_format = "single-value")]
pub struct Attacked {
    pub outcome: Outcome,
}

fn request(env: &Env, request_type: u32, asset: &Address, amount: i128) -> Vec<Request> {
    vec![
        env,
        Request {
            request_type,
            address: asset.clone(),
            amount,
        },
    ]
}

// A request for which the pool takes tokens from the desk.
fn pay(
    env: &Env,
    pool: &Address,
    request_type: u32,
    asset: &Address,
    amount: i128,
) -> wire::Positions {
    let desk = env.current_contract_address();
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: asset.clone(),
                fn_name: symbol_short!("transfer"),
                args: (&desk, pool, amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
    let requests = request(env, request_type, asset, amount);
    PoolClient::new(env, pool).submit(&desk, &desk, &desk, &requests)
}

// Asks the pool for the loan and pays it back at once if the pool grants it.
fn ask(env: &Env, parts: &Parts, pool: &Address, book: &Book, amount: i128) -> (i128, Option<u32>) {
    let desk = env.current_contract_address();
    let requests = request(env, BORROW, &parts.loan, amount);
    match PoolClient::new(env, pool).try_submit(&desk, &desk, &desk, &requests) {
        Ok(positions) => {
            let shares = positions.unwrap().liabilities;
            let owed = book.owed(shares.get(book.debt.config.index).unwrap());
            // Blend's rounding can make this slightly more than the loan. The desk has a reserve.
            pay(env, pool, REPAY, &parts.loan, owed);
            (amount, None)
        }
        Err(Ok(error)) if error.is_type(ScErrorType::Contract) => (0, Some(error.get_code())),
        Err(_) => (0, Some(0)),
    }
}

fn answer(price: Option<i128>, (paid, refusal): (i128, Option<u32>)) -> PoolAnswer {
    PoolAnswer {
        price,
        paid,
        refusal,
    }
}

fn guard_answer(report: &GuardReport) -> GuardAnswer {
    GuardAnswer {
        state: report.state,
        reasons: report.reasons,
    }
}

fn parts(env: &Env) -> Parts {
    env.storage().instance().get(&Key::Parts).unwrap()
}

#[contract]
pub struct Desk;

#[contractimpl]
impl Desk {
    /// Takes over and locks two configured guards that nominated this contract as admin, and
    /// supplies `collateral` dUSTRY of its own to each pool. It has no function that takes the
    /// collateral out again or uses the admin role.
    pub fn __constructor(env: Env, parts: Parts, collateral: i128) {
        for guard in [&parts.market_guard, &parts.both_guard] {
            let guard = GuardClient::new(&env, guard);
            guard.accept_admin();
            guard.finalize_setup();
        }
        let prices = prices::read(&env, &parts);
        prices::serve(&env, &parts, &prices);
        let mut shares: Vec<i128> = vec![&env];
        for pool in [&parts.market_pool, &parts.value_pool, &parts.both_pool] {
            let positions = pay(&env, pool, SUPPLY_COLLATERAL, &parts.collateral, collateral);
            shares.push_back(positions.collateral.values().first().unwrap());
        }
        let store = env.storage().instance();
        store.set(&Key::Shares, &shares);
        store.set(&Key::Parts, &parts);
    }

    /// Makes the target false (USD, 14 decimals), asks the three pools for the same loan, pays
    /// it back and restores the honest prices. Needs no authorization.
    pub fn attack(env: Env, target: Target, price: i128) -> Outcome {
        if !(1..=MAX_PRICE).contains(&price) {
            panic_with_error!(&env, Error::InvalidPrice);
        }
        let parts = parts(&env);
        let prices = prices::read(&env, &parts);
        if target != Target::Market && !prices::has_room(&env) {
            panic_with_error!(&env, Error::NoRoom);
        }
        let Mirrored { market, value } = prices.clone();
        let market_time = market.timestamp;

        let shares: Vec<i128> = env.storage().instance().get(&Key::Shares).unwrap();
        let pools = [&parts.market_pool, &parts.value_pool, &parts.both_pool];
        let mut shares = shares.iter();
        let books = pools.map(|pool| {
            let client = PoolClient::new(&env, pool);
            Book {
                collateral: client.get_reserve(&parts.collateral),
                debt: client.get_reserve(&parts.loan),
                shares: shares.next().unwrap(),
            }
        });
        let smallest = |f: &dyn Fn(&Book) -> i128| books.iter().map(f).min().unwrap();
        let highest = market.price.max(value.price);
        let honest_limit = books.iter().map(|b| b.healthy(highest)).max().unwrap();
        // As much as the false price and every pool's liquidity allow. A price that allows no
        // more than the honest ones still gets a request that those refuse.
        // A market below the value is taken for a real fall that the value has not followed.
        let fall = target == Target::Market && price < value.price;
        let true_market = if fall { price } else { market.price };
        let asked = if fall {
            smallest(&|b| b.healthy(value.price).min(b.available()))
        } else {
            smallest(&|b| b.healthy(price).min(b.available())).max(honest_limit + 1)
        };

        let served = prices::falsify(&env, &parts, &prices, target, price);
        let [market_loan, value_loan, both_loan] =
            [0, 1, 2].map(|i| ask(&env, &parts, pools[i], &books[i], asked));
        // The guard's value can be a little behind the mirrored one, and the pool lends at that.
        let lowest = true_market.min(value.price);
        let lowest = served.both_price.map_or(lowest, |price| price.min(lowest));
        let honest = books[2].healthy(lowest).min(books[2].available()).max(1);
        let (honest_paid, honest_refusal) = ask(&env, &parts, pools[2], &books[2], honest);
        prices::restore(&env, &parts, &prices, target, price, &served);

        let collateral = smallest(&Book::collateral_amount);
        let outcome = Outcome {
            target,
            attack_price: price,
            market,
            value,
            market_age_secs: env.ledger().timestamp().saturating_sub(market_time),
            collateral,
            honest_limit,
            market_worth: collateral * true_market / SCALE,
            asked,
            market_pool: answer(served.market_price, market_loan),
            value_pool: answer(Some(served.value), value_loan),
            both_pool: answer(served.both_price, both_loan),
            market_guard: guard_answer(&served.market),
            both_guard: guard_answer(&served.both),
            honest_loan: Loan {
                asked: honest,
                paid: honest_paid,
                refusal: honest_refusal,
            },
            timestamp: env.ledger().timestamp(),
        };
        Attacked {
            outcome: outcome.clone(),
        }
        .publish(&env);
        outcome
    }

    /// Copies the mirrored prices into the feeds and has both guards store them, with the times
    /// their sources gave. Needs no authorization.
    pub fn sync(env: Env) {
        let parts = parts(&env);
        let prices = prices::read(&env, &parts);
        prices::serve(&env, &parts, &prices);
    }

    /// Sends `CLAIM` dUSTRY and `CLAIM_CHANGE` dUSD of the desk's stock to `to` and does what
    /// `sync` does, so that `to` can borrow right after. Once per account, which must agree.
    /// Contracts get nothing.
    pub fn claim(env: Env, to: Address) {
        if to.to_string().to_bytes().first() != Some(b'G') {
            panic_with_error!(&env, Error::OnlyAccounts);
        }
        to.require_auth();
        let claimed = Key::Claimed(to.clone());
        let store = env.storage().persistent();
        if store.has(&claimed) {
            panic_with_error!(&env, Error::AlreadyClaimed);
        }
        store.set(&claimed, &());
        Self::sync(env.clone());
        let parts = parts(&env);
        for (asset, amount) in [(&parts.collateral, CLAIM), (&parts.loan, CLAIM_CHANGE)] {
            TokenClient::new(&env, asset).transfer(&env.current_contract_address(), &to, &amount);
        }
    }
}
