#![no_std]
//! A mock price feed that only its owner can write. The desk's pools lend on it, so an open
//! feed like `mocks` would let anyone empty them between two attacks.

use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Symbol};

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
    Owner,
    Price(Asset),
}

#[contract]
pub struct DeskFeed;

#[contractimpl]
impl DeskFeed {
    pub fn __constructor(env: Env, owner: Address) {
        env.storage().instance().set(&Key::Owner, &owner);
    }

    pub fn set_price(env: Env, asset: Asset, data: PriceData) {
        let store = env.storage().instance();
        store.get::<_, Address>(&Key::Owner).unwrap().require_auth();
        store.set(&Key::Price(asset), &data);
    }

    pub fn decimals(_env: Env) -> u32 {
        14
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage().instance().get(&Key::Price(asset))
    }
}
