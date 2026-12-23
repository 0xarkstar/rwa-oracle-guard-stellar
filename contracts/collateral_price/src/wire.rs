// Mirror the guard's wire format without linking its exports into this Wasm.
use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol, Vec};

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
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum State {
    Normal,
    Caution,
    Halt,
}

#[contracttype]
#[derive(Clone)]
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

pub const SOURCES_LOW: u32 = 1 << 0;
pub const NO_SOURCES: u32 = 1 << 1;
pub const DISPERSION: u32 = 1 << 2;
pub const NAV_DEVIATION: u32 = 1 << 5;
pub const NAV_JUMP: u32 = 1 << 6;
pub const CLOSED_MARKET_MOVE: u32 = 1 << 7;
pub const SNAPSHOT_STALE: u32 = 1 << 8;
pub const THIN_MARKET: u32 = 1 << 9;
pub const CHALLENGED: u32 = 1 << 12;
pub const FALLBACK_PRICE: u32 = 1 << 14;
pub const NAV_DISAGREE: u32 = 1 << 17;

#[allow(dead_code)]
#[contractclient(name = "GuardClient")]
trait Guard {
    fn refresh(env: Env, asset: Asset) -> GuardReport;
    fn evaluate(env: Env, asset: Asset) -> GuardReport;
    fn status(env: Env, asset: Asset) -> GuardReport;
    fn pending_nav(env: Env, asset: Asset) -> Option<PriceData>;
    fn base(env: Env) -> Asset;
    fn assets(env: Env) -> Vec<Asset>;
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>>;
}
