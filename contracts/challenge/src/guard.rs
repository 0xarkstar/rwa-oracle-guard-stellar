// Local wire types keep the guard's entry points out of the challenge Wasm.
use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Copy, Eq, PartialEq)]
pub enum State {
    Normal,
    Caution,
    Halt,
}

#[contracttype]
pub struct GuardReport {
    pub state: State,
    pub reasons: u32,
    pub price: i128,
    pub nav_usd: Option<i128>,
    pub median: Option<i128>,
    pub sources_fresh: u32,
    pub sources_total: u32,
    pub timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "GuardClient")]
trait Guard {
    fn status(env: Env, asset: Asset) -> GuardReport;
    fn evaluate(env: Env, asset: Asset) -> GuardReport;
    fn refresh(env: Env, asset: Asset) -> GuardReport;
    fn decimals(env: Env) -> u32;
    fn set_challenge_flag(env: Env, asset: Asset, active: bool);
}
