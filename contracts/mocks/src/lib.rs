#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, BytesN, Env,
    String, Symbol, I256, U256,
};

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
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedStonePrice {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[contracttype]
enum Key {
    Decimals,
    Sep(Asset),
    Red(String),
    Chain(BytesN<32>, u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum MockError {
    MissingFeed = 1,
}

/// Test and demo feeds. Anyone can overwrite the data.
#[contract]
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn set_sep(env: Env, asset: Asset, data: PriceData, decimals: u32) {
        env.storage().instance().set(&Key::Decimals, &decimals);
        env.storage().persistent().set(&Key::Sep(asset), &data);
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&Key::Decimals).unwrap_or(14)
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage().persistent().get(&Key::Sep(asset))
    }

    pub fn resolution(_env: Env) -> u32 {
        300
    }

    // The demo feed retains only the latest sample.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        let resolution = u64::from(Self::resolution(env.clone()));
        Self::lastprice(env, asset).filter(|p| p.timestamp / resolution == timestamp / resolution)
    }

    pub fn set_red(env: Env, feed_id: String, data: RedStonePrice) {
        env.storage().persistent().set(&Key::Red(feed_id), &data);
    }

    pub fn read_price_data_for_feed(env: Env, feed_id: String) -> RedStonePrice {
        env.storage()
            .persistent()
            .get(&Key::Red(feed_id))
            .unwrap_or_else(|| panic_with_error!(&env, MockError::MissingFeed))
    }

    pub fn set_chain(env: Env, data_id: BytesN<32>, decimals: u32, data: Round) {
        env.storage()
            .persistent()
            .set(&Key::Chain(data_id, decimals), &data);
    }

    pub fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> Round {
        env.storage()
            .persistent()
            .get(&Key::Chain(data_id, decimals))
            .unwrap_or_else(|| panic_with_error!(&env, MockError::MissingFeed))
    }
}
