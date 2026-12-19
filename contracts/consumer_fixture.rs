use guard::{Guard, GuardClient, SCALE};
use mocks::{MockOracle, MockOracleClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger},
    token::{self, StellarAssetClient},
    vec, Address, Env, Vec,
};

pub const NOW: u64 = 30_000;
pub const PAR: i128 = 100 * SCALE;
pub const BP: i128 = PAR / 10_000;

pub struct Fixture {
    pub env: Env,
    pub admin: Address,
    pub guard: Address,
    pub feed: Address,
    pub token: Address,
    pub alice: Address,
    pub bob: Address,
}

pub fn asset() -> guard::Asset {
    guard::Asset::Other(symbol_short!("RWA"))
}

impl Fixture {
    pub fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(NOW);
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let token = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let f = Self {
            admin: admin.clone(),
            guard: env.register(Guard, (&admin, &Address::generate(&env), &600u64)),
            feed: env.register(MockOracle, ()),
            token,
            alice: Address::generate(&env),
            bob: Address::generate(&env),
            env,
        };
        let e = &f.env;
        let sac = StellarAssetClient::new(e, &f.token);
        for account in [&f.admin, &f.alice, &f.bob] {
            sac.mint(account, &1_000_000_000);
        }
        let g = f.guard();
        g.set_asset(
            &asset(),
            &guard::AssetConfig {
                sources: vec![
                    e,
                    guard::Feed {
                        source: guard::Source::Sep40(guard::Sep40 {
                            contract: f.feed.clone(),
                            asset: asset(),
                        }),
                        max_age_secs: 3600,
                    },
                ],
                fx: Vec::new(e),
                token: None,
                watch_holders: Vec::new(e),
                nav: Some(guard::NavConfig {
                    publishers: vec![e, admin.clone()],
                    nav_quorum: 1,
                    max_age_secs: 3600,
                    quote: guard::Quote::Usd,
                    expected_daily_accrual_bps: 0,
                    jump_tolerance_bps: 0,
                    nav_agree_bps: 0,
                }),
                thresholds: guard::Thresholds {
                    min_sources: 1,
                    max_fallback_age_secs: 3600,
                    max_dispersion_bps: 50,
                    nav_dev_caution_bps: 100,
                    nav_dev_halt_bps: 500,
                    snapshot_max_age_secs: 3600,
                    min_volume_24h_usd: 0,
                    min_trades_24h: 0,
                    closed_move_bps: 40,
                },
                schedule: guard::Schedule {
                    always_open: true,
                    weekday_mask: 0,
                    open_minute: 0,
                    close_minute: 0,
                },
                attesters: vec![e, admin.clone()],
                min_attesters: 1,
                issuer: admin,
                challenge_contract: None,
            },
        );
        g.finalize_setup();
        f.publish_par(NOW);
        f
    }

    pub fn publish_par(&self, ts: u64) {
        self.env.ledger().set_timestamp(ts);
        self.quote(PAR, ts);
        self.guard().publish_nav(&asset(), &self.admin, &PAR, &ts);
        self.guard().post_snapshot(
            &asset(),
            &self.admin,
            &guard::MarketSnapshot {
                volume_24h_usd: 0,
                trades_24h: 0,
                unique_traders_24h: 0,
                depth_usd: 0,
                ts,
            },
        );
    }

    pub fn guard(&self) -> GuardClient<'_> {
        GuardClient::new(&self.env, &self.guard)
    }

    pub fn balance(&self, who: &Address) -> i128 {
        token::Client::new(&self.env, &self.token).balance(who)
    }

    pub fn quote(&self, price: i128, timestamp: u64) {
        MockOracleClient::new(&self.env, &self.feed).set_sep(
            &mocks::Asset::Other(symbol_short!("RWA")),
            &mocks::PriceData { price, timestamp },
            &14,
        );
    }

    pub fn refresh(&self, ts: u64, price: i128) -> guard::State {
        self.env.ledger().set_timestamp(ts);
        self.quote(price, ts);
        self.guard().refresh(&asset()).state
    }
}
