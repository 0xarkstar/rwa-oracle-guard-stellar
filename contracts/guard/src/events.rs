use crate::{Asset, IssuerFlag, MarketSnapshot, State};
use soroban_sdk::{contractevent, Address};

#[contractevent]
pub struct Initialized {
    pub admin: Address,
}

#[contractevent]
pub struct SetupFinalized {}

#[contractevent]
pub struct AssetConfigured {
    #[topic]
    pub asset: Asset,
}

#[contractevent]
pub struct NavPublished {
    #[topic]
    pub asset: Asset,
    pub nav: i128,
    pub ts: u64,
}

#[contractevent]
pub struct SnapshotPosted {
    #[topic]
    pub asset: Asset,
    pub snapshot: MarketSnapshot,
}

#[contractevent]
pub struct IssuerChanged {
    #[topic]
    pub asset: Asset,
    pub flag: IssuerFlag,
}

#[contractevent]
pub struct ChallengeChanged {
    #[topic]
    pub asset: Asset,
    pub active: bool,
}

#[contractevent]
pub struct AdminHalt {
    #[topic]
    pub asset: Asset,
    pub active: bool,
}

#[contractevent]
pub struct StateChanged {
    #[topic]
    pub asset: Asset,
    pub state: State,
    pub reasons: u32,
    pub timestamp: u64,
}

#[contractevent]
pub struct Queued {
    pub action: crate::Action,
    pub eta: u64,
}
