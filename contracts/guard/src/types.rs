use soroban_sdk::{contracttype, Address, BytesN, String, Symbol, Vec};

pub const DECIMALS: u32 = 14;
pub const SCALE: i128 = 100_000_000_000_000;
pub const RESOLUTION: u32 = 300;
pub const WINDOW: u64 = 86_400;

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
pub const SOURCE_CHANGE: u32 = 1 << 15;
pub const REFRESH_REQUIRED: u32 = 1 << 16;
pub const NAV_DISAGREE: u32 = 1 << 17;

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
    pub publishers: Vec<Address>,
    pub nav_quorum: u32,
    pub max_age_secs: u64,
    pub quote: Quote,
    pub expected_daily_accrual_bps: u32,
    pub jump_tolerance_bps: u32,
    pub nav_agree_bps: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct Thresholds {
    pub max_fallback_age_secs: u64,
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

pub use asset_config::AssetConfig;

mod asset_config {
    // SDK 30 testutils calls try_into() on &Option<NavConfig>, but XDR's
    // Option conversion requires From and contracttype derives TryFrom.
    // Keep the fallible conversion local to this struct's generated code.
    #![no_implicit_prelude]
    use super::*;
    use ::core::{convert::TryFrom, prelude::rust_2018::*};
    use ::soroban_sdk;

    trait FieldInto<T> {
        type Error;
        fn try_into(&self) -> Result<T, Self::Error>;
    }

    impl<'a, T: ?Sized, U: TryFrom<&'a T>> FieldInto<U> for &'a T {
        type Error = U::Error;
        fn try_into(&self) -> Result<U, Self::Error> {
            U::try_from(*self)
        }
    }

    impl<U, E> FieldInto<U> for Option<NavConfig>
    where
        U: From<()> + for<'a> TryFrom<&'a NavConfig, Error = E>,
    {
        type Error = E;
        fn try_into(&self) -> Result<U, E> {
            match self {
                Some(nav) => U::try_from(nav),
                None => Ok(().into()),
            }
        }
    }

    #[contracttype]
    #[derive(Clone)]
    pub struct AssetConfig {
        pub sources: Vec<Feed>,
        pub fx: Vec<Feed>,
        pub token: Option<Address>,
        pub watch_holders: Vec<Address>,
        pub nav: Option<NavConfig>,
        pub thresholds: Thresholds,
        pub schedule: Schedule,
        pub attesters: Vec<Address>,
        pub min_attesters: u32,
        pub issuer: Address,
        pub challenge_contract: Option<Address>,
    }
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

#[contracttype]
#[derive(Clone, Copy)]
pub(crate) struct AcceptedNav {
    pub price: i128,
    pub low: i128,
    pub high: i128,
    pub timestamp: u64,
}

pub(crate) struct Inputs {
    pub asset: Asset,
    pub nav: Option<AcceptedNav>,
    pub pending: bool,
    pub disagree: bool,
    pub snapshot: Option<MarketSnapshot>,
    pub issuer: IssuerFlag,
    pub challenged: bool,
    pub halted: bool,
    pub last_open_normal: Option<i128>,
    pub last_normal: Option<PriceData>,
    pub last_usable: Option<i128>,
}
