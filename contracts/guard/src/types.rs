use soroban_sdk::{contracttype, Address, BytesN, String, Symbol, Vec};

pub const DECIMALS: u32 = 14;
pub const SCALE: i128 = 100_000_000_000_000;
pub const RESOLUTION: u32 = 300;

pub const SOURCES_LOW: u32 = 1 << 0;
pub const NO_SOURCES: u32 = 1 << 1;
pub const DISPERSION: u32 = 1 << 2;
pub const NAV_STALE: u32 = 1 << 3;
pub const FX_STALE: u32 = 1 << 4;
pub const NAV_DEVIATION: u32 = 1 << 5;
pub const NAV_JUMP: u32 = 1 << 6;
pub const CLOSED_MARKET_MOVE: u32 = 1 << 7;
pub const SNAPSHOT_STALE: u32 = 1 << 8;
pub const THIN_MARKET: u32 = 1 << 9;
pub const ISSUER_FREEZE: u32 = 1 << 10;
pub const REDEMPTIONS_PAUSED: u32 = 1 << 11;
pub const CHALLENGED: u32 = 1 << 12;
pub const ADMIN_HALT: u32 = 1 << 13;
pub const FALLBACK_PRICE: u32 = 1 << 14;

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
#[derive(Clone)]
pub struct Sep40 {
    pub contract: Address,
    pub asset: Asset,
}

#[contracttype]
#[derive(Clone)]
pub struct RedStone {
    pub contract: Address,
    pub feed_id: String,
}

#[contracttype]
#[derive(Clone)]
pub struct Chainlink {
    pub contract: Address,
    pub data_id: BytesN<32>,
    pub decimals: u32,
}

#[contracttype]
#[derive(Clone)]
pub enum Source {
    Sep40(Sep40),
    RedStone(RedStone),
    Chainlink(Chainlink),
}

#[contracttype]
#[derive(Clone)]
pub struct Feed {
    pub source: Source,
    pub max_age_secs: u64,
}

#[contracttype]
#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Quote {
    Usd,
    Fx,
}

#[contracttype]
#[derive(Clone)]
pub struct NavConfig {
    pub publisher: Address,
    pub max_age_secs: u64,
    pub quote: Quote,
    pub expected_daily_accrual_bps: u32,
    pub jump_tolerance_bps: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct Thresholds {
    pub min_sources: u32,
    pub max_dispersion_bps: u32,
    pub nav_dev_caution_bps: u32,
    pub nav_dev_halt_bps: u32,
    pub snapshot_max_age_secs: u64,
    pub min_volume_24h_usd: i128,
    pub min_trades_24h: u32,
    pub closed_move_bps: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct Schedule {
    pub always_open: bool,
    pub weekday_mask: u32,
    pub open_minute: u32,
    pub close_minute: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct AssetConfig {
    pub sources: Vec<Feed>,
    pub fx: Vec<Feed>,
    pub token: Option<Address>,
    pub watch_holders: Vec<Address>,
    pub nav: NavConfig,
    pub thresholds: Thresholds,
    pub schedule: Schedule,
    pub attester: Address,
    pub issuer: Address,
    pub challenge_contract: Option<Address>,
}

#[contracttype]
#[derive(Clone)]
pub struct MarketSnapshot {
    pub volume_24h_usd: i128,
    pub trades_24h: u32,
    pub unique_traders_24h: u32,
    pub depth_usd: i128,
    pub ts: u64,
}

#[contracttype]
#[derive(Clone, Copy, Default)]
pub enum IssuerFlag {
    #[default]
    None,
    Frozen,
    RedemptionsPaused,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum State {
    Normal,
    Caution,
    Halt,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardRound {
    pub price: i128,
    pub state: State,
    pub reasons: u32,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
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

pub(crate) struct Inputs {
    pub nav: Option<PriceData>,
    pub previous: Option<PriceData>,
    pub snapshot: Option<MarketSnapshot>,
    pub issuer: IssuerFlag,
    pub challenged: bool,
    pub halted: bool,
    pub last_open_normal: Option<i128>,
    pub last_normal: Option<i128>,
    pub last_usable: Option<i128>,
}
