use crate::{Asset, Claim};
use soroban_sdk::{contractevent, Address, BytesN};

#[contractevent]
pub struct Commit {
    #[topic]
    pub id: u64,
    #[topic]
    pub asset: Asset,
    pub challenger: Address,
    pub bond: i128,
    pub commitment: BytesN<32>,
}

#[contractevent]
pub struct Reveal {
    #[topic]
    pub id: u64,
    pub claim: Claim,
}

#[contractevent]
pub struct Dispute {
    #[topic]
    pub id: u64,
    pub disputer: Address,
}

#[contractevent]
pub struct Resolve {
    #[topic]
    pub id: u64,
    pub challenger_wins: bool,
}

#[contractevent]
pub struct Finalize {
    #[topic]
    pub id: u64,
    pub challenger_wins: bool,
    pub reward: i128,
}

#[contractevent]
pub struct Slash {
    #[topic]
    pub id: u64,
    pub loser: Address,
    pub to_pool: i128,
    pub to_winner: i128,
}

#[contractevent]
pub struct Expire {
    #[topic]
    pub id: u64,
}

#[contractevent]
pub struct CautionExpired {
    #[topic]
    pub id: u64,
}

#[contractevent]
pub struct PoolShort {
    #[topic]
    pub id: u64,
    pub requested: i128,
    pub paid: i128,
}

#[contractevent]
pub struct Refund {
    #[topic]
    pub id: u64,
}

#[contractevent]
pub struct FlagFailed {
    #[topic]
    pub id: u64,
    pub asset: Asset,
    pub active: bool,
}
