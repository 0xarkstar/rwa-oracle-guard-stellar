// Mirror the guard and feed wire formats without linking their exports into this Wasm.
use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol};

#[contracttype]
#[derive(Clone)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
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
    fn accept_admin(env: Env);
    fn finalize_setup(env: Env);
    fn publish_nav(env: Env, asset: Asset, publisher: Address, nav: i128, ts: u64);
    fn refresh(env: Env, asset: Asset) -> GuardReport;
    fn evaluate(env: Env, asset: Asset) -> GuardReport;
}

#[allow(dead_code)]
#[contractclient(name = "FeedClient")]
trait Feed {
    fn set_sep(env: Env, asset: Asset, data: PriceData, decimals: u32);
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}
