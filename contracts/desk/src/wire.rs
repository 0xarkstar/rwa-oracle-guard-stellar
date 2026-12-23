// Mirror the guard, feed and Blend wire formats without linking their exports into this Wasm.
use soroban_sdk::{contractclient, contracttype, Address, Env, Map, Symbol, Vec};

#[contracttype]
#[derive(Clone)]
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

#[allow(dead_code)]
#[contractclient(name = "GuardClient")]
trait Guard {
    fn accept_admin(env: Env);
    fn finalize_setup(env: Env);
    fn publish_nav(env: Env, asset: Asset, publisher: Address, nav: i128, ts: u64);
    fn refresh(env: Env, asset: Asset) -> GuardReport;
    fn status(env: Env, asset: Asset) -> GuardReport;
}

#[allow(dead_code)]
#[contractclient(name = "FeedClient")]
trait Feed {
    fn set_price(env: Env, asset: Asset, data: PriceData);
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

// blend-contracts-v2, pool/src/pool/actions.rs, user.rs, reserve.rs and storage.rs.
#[contracttype]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
pub struct ReserveConfig {
    pub index: u32,
    pub decimals: u32,
    pub c_factor: u32,
    pub l_factor: u32,
    pub util: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_two: u32,
    pub r_three: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub enabled: bool,
}

#[contracttype]
pub struct ReserveData {
    pub d_rate: i128,
    pub b_rate: i128,
    pub ir_mod: i128,
    pub b_supply: i128,
    pub d_supply: i128,
    pub backstop_credit: i128,
    pub last_time: u64,
}

#[contracttype]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
}

#[allow(dead_code)]
#[contractclient(name = "PoolClient")]
trait Pool {
    fn get_reserve(env: Env, asset: Address) -> Reserve;
    fn submit(
        env: Env,
        from: Address,
        spender: Address,
        to: Address,
        requests: Vec<Request>,
    ) -> Positions;
}
