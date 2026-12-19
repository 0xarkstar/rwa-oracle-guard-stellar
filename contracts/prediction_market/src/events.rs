use crate::{MarketSpec, Reason, Side};
use soroban_sdk::{contractevent, Address};

#[contractevent]
pub struct Created {
    #[topic]
    pub id: u64,
    pub creator: Address,
    pub spec: MarketSpec,
}

#[contractevent]
pub struct Bet {
    #[topic]
    pub id: u64,
    #[topic]
    pub user: Address,
    pub side: Side,
    pub amount: i128,
}

#[contractevent]
pub struct Deferred {
    #[topic]
    pub id: u64,
    pub reason: Reason,
}

#[contractevent]
pub struct Settled {
    #[topic]
    pub id: u64,
    pub outcome: Side,
    pub price: i128,
}

#[contractevent]
pub struct Voided {
    #[topic]
    pub id: u64,
}

#[contractevent]
pub struct Claimed {
    #[topic]
    pub id: u64,
    #[topic]
    pub user: Address,
    pub amount: i128,
}
