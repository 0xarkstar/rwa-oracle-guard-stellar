#![no_std]
//! A testnet copy of one mainnet USTRY price. One account, fixed at deployment, writes it.
//! The SEP-40 reads that the guard and the pools use are open to everyone.

#[cfg(test)]
mod test;

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, Address,
    Env, Symbol,
};

const DECIMALS: u32 = 14;
const USTRY: Symbol = symbol_short!("USTRY");
const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_TARGET: u32 = 60 * 17_280;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
enum Key {
    Writer,
    Last,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    /// The price is zero or less.
    InvalidPrice = 1,
    /// The timestamp is later than the ledger.
    FutureTime = 2,
    /// The timestamp is before the stored one.
    OlderTime = 3,
}

#[contract]
pub struct Mirror;

#[contractimpl]
impl Mirror {
    pub fn __constructor(env: Env, writer: Address) {
        env.storage().instance().set(&Key::Writer, &writer);
    }

    /// Stores the source's price, in 14 decimals, with the source's own timestamp.
    /// The same timestamp may be written again, so that a wrong price can be corrected.
    pub fn set(env: Env, data: PriceData) {
        Self::writer(env.clone()).require_auth();
        if data.price <= 0 {
            panic_with_error!(&env, Error::InvalidPrice);
        }
        if data.timestamp > env.ledger().timestamp() {
            panic_with_error!(&env, Error::FutureTime);
        }
        let store = env.storage().instance();
        let last: Option<PriceData> = store.get(&Key::Last);
        if last.is_some_and(|last| data.timestamp < last.timestamp) {
            panic_with_error!(&env, Error::OlderTime);
        }
        store.set(&Key::Last, &data);
        store.extend_ttl(TTL_THRESHOLD, TTL_TARGET);
    }

    pub fn writer(env: Env) -> Address {
        env.storage().instance().get(&Key::Writer).unwrap()
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    /// None for any asset but `Other("USTRY")`, and before the first write.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        if asset != Asset::Other(USTRY) {
            return None;
        }
        env.storage().instance().get(&Key::Last)
    }
}
