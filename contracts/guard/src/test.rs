use super::*;
use mocks::{MockOracle, MockOracleClient};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Events, IssuerFlags, Ledger},
    token::StellarAssetClient,
    vec, BytesN, String, Symbol, I256, U256,
};

mod depth;

const DAY: u64 = 86_400;
const NOW: u64 = 4 * DAY + 9 * 3600; // Monday, 09:00 UTC
const PAR: i128 = 100 * SCALE;
const BP: i128 = PAR / 10_000;

struct Fixture {
    env: Env,
    guard: Address,
    admin: Address,
    guardian: Address,
    oracle: Address,
    asset: Asset,
    cfg: AssetConfig,
}

fn sep(contract: &Address, symbol: Symbol, age: u64) -> Feed {
    Feed {
        source: Source::Sep40(Sep40 {
            contract: contract.clone(),
            asset: Asset::Other(symbol),
        }),
        max_age_secs: age,
    }
}

fn snapshot(ts: u64) -> MarketSnapshot {
    MarketSnapshot {
        volume_24h_usd: 1000 * SCALE,
        trades_24h: 20,
        unique_traders_24h: 12,
        depth_usd: 50 * SCALE,
        ts,
    }
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(NOW);
        env.mock_all_auths();
        let oracle = env.register(MockOracle, ());
        let admin = Address::generate(&env);
        let guardian = Address::generate(&env);
        let guard = env.register(Guard, (&admin, &guardian, &600u64));
        let asset = Asset::Stellar(Address::generate(&env));
        let cfg = AssetConfig {
            sources: vec![&env, sep(&oracle, symbol_short!("RWA"), 10 * DAY)],
            fx: Vec::new(&env),
            token: None,
            watch_holders: Vec::new(&env),
            nav: Some(NavConfig {
                publishers: vec![&env, Address::generate(&env)],
                nav_quorum: 1,
                max_age_secs: 10 * DAY,
                quote: Quote::Usd,
                expected_daily_accrual_bps: 20,
                jump_tolerance_bps: 10,
                nav_agree_bps: 10,
            }),
            thresholds: Thresholds {
                min_sources: 1,
                max_fallback_age_secs: 3 * DAY,
                max_dispersion_bps: 50,
                nav_dev_caution_bps: 100,
                nav_dev_halt_bps: 500,
                snapshot_max_age_secs: 10 * DAY,
                min_volume_24h_usd: 1000 * SCALE,
                min_trades_24h: 20,
                closed_move_bps: 40,
            },
            schedule: Schedule {
                always_open: true,
                weekday_mask: 0b11111,
                open_minute: 540,
                close_minute: 1020,
            },
            attesters: vec![&env, Address::generate(&env)],
            min_attesters: 1,
            issuer: Address::generate(&env),
            challenge_contract: Some(Address::generate(&env)),
        };
        let f = Self {
            env,
            guard,
            admin,
            guardian,
            oracle,
            asset,
            cfg,
        };
        f.configure();
        f.price(PAR);
        f
    }

    fn ready() -> Self {
        let f = Self::new();
        f.client().publish_nav(&f.asset, &f.publisher(), &PAR, &NOW);
        f.client()
            .post_snapshot(&f.asset, &f.attester(), &snapshot(NOW));
        f
    }

    fn publisher(&self) -> Address {
        self.cfg.nav.as_ref().unwrap().publishers.first().unwrap()
    }
    fn attester(&self) -> Address {
        self.cfg.attesters.first().unwrap()
    }
    fn client(&self) -> GuardClient<'_> {
        GuardClient::new(&self.env, &self.guard)
    }
    fn mock(&self) -> MockOracleClient<'_> {
        MockOracleClient::new(&self.env, &self.oracle)
    }
    fn configure(&self) {
        self.client().set_asset(&self.asset, &self.cfg);
    }
    fn feed(&self, symbol: Symbol, price: i128, timestamp: u64) {
        self.mock().set_sep(
            &mocks::Asset::Other(symbol),
            &mocks::PriceData { price, timestamp },
            &14,
        );
    }
    fn price(&self, price: i128) {
        self.feed(symbol_short!("RWA"), price, self.env.ledger().timestamp());
    }
    fn evaluate(&self) -> GuardReport {
        self.client().evaluate(&self.asset)
    }
    fn check(&self, state: State, reasons: u32) -> GuardReport {
        let r = self.evaluate();
        assert_eq!((r.state, r.reasons), (state, reasons));
        r
    }
    fn add_redstone(&mut self) {
        self.cfg.sources.push_back(Feed {
            source: Source::RedStone(RedStone {
                contract: self.oracle.clone(),
                feed_id: String::from_str(&self.env, "CETES"),
            }),
            max_age_secs: 60,
        });
    }
    fn mixed(&mut self) {
        self.add_redstone();
        self.cfg.sources.push_back(Feed {
            source: Source::Chainlink(Chainlink {
                contract: self.oracle.clone(),
                data_id: BytesN::from_array(&self.env, &[3; 32]),
                decimals: 18,
            }),
            max_age_secs: 90,
        });
        self.configure();
    }
    fn red(&self, price: i128) {
        self.mock().set_red(
            &String::from_str(&self.env, "CETES"),
            &mocks::RedStonePrice {
                package_timestamp: 0,
                price: U256::from_u128(&self.env, (price / 1_000_000) as u128),
                write_timestamp: NOW * 1000 + 999,
            },
        );
    }
    fn chain(&self, price: i128) {
        self.mock().set_chain(
            &BytesN::from_array(&self.env, &[3; 32]),
            &18,
            &mocks::Round {
                answer: I256::from_i128(&self.env, price * 10_000 + 9999),
                round_id: u64::MAX,
                timestamp: NOW,
            },
        );
    }
}

#[test]
fn missing_feeds_and_median_one_through_four() {
    let mut f = Fixture::ready();
    f.mixed();
    f.cfg
        .sources
        .push_back(sep(&f.oracle, symbol_short!("OTHER"), 60));
    f.configure();
    let r = f.check(State::Normal, 0);
    assert_eq!(
        (r.sources_fresh, r.sources_total, r.median),
        (1, 4, Some(PAR))
    );
    f.red(PAR + 40 * BP);
    assert_eq!(f.evaluate().median, Some(PAR + 20 * BP));
    f.chain(PAR + 10 * BP);
    assert_eq!(f.evaluate().median, Some(PAR + 10 * BP));
    f.feed(symbol_short!("OTHER"), PAR - 3, NOW);
    assert_eq!(f.check(State::Normal, 0).median, Some(PAR + 5 * BP));
}

#[test]
fn sep_scaling_and_invalid_samples() {
    let mut f = Fixture::ready();
    let other = mocks::Asset::Other(symbol_short!("RWA"));
    f.mock().set_sep(
        &other,
        &mocks::PriceData {
            price: 100_000,
            timestamp: NOW,
        },
        &3,
    );
    assert_eq!(f.check(State::Normal, 0).price, PAR);
    f.mixed();
    f.chain(-1);
    f.red(0);
    for (price, decimals, timestamp) in
        [(i128::MAX, 0, NOW), (1, u32::MAX, NOW), (PAR, 14, NOW + 1)]
    {
        f.mock()
            .set_sep(&other, &mocks::PriceData { price, timestamp }, &decimals);
        let r = f.check(State::Halt, NO_SOURCES | FALLBACK_PRICE);
        assert_eq!((r.price, r.median), (PAR, None));
    }
}

#[test]
fn per_source_age_and_quorum() {
    let mut f = Fixture::ready();
    f.cfg.sources = vec![&f.env, sep(&f.oracle, symbol_short!("RWA"), 30)];
    f.cfg.thresholds.min_sources = 2;
    f.mixed();
    f.red(PAR);
    f.chain(PAR);
    for (age, count, state, reasons) in [
        (30, 3, State::Normal, 0),
        (31, 2, State::Normal, 0),
        (60, 2, State::Normal, 0),
        (61, 1, State::Caution, SOURCES_LOW),
        (90, 1, State::Caution, SOURCES_LOW),
        (91, 0, State::Halt, NO_SOURCES | FALLBACK_PRICE),
    ] {
        f.env.ledger().set_timestamp(NOW + age);
        assert_eq!(f.check(state, reasons).sources_fresh, count);
    }
}

#[test]
fn optional_nav_xdr_matches_contract_encoding() {
    use soroban_sdk::{xdr::ScVal, IntoVal, TryFromVal, Val};
    let mut f = Fixture::new();
    for nav in [f.cfg.nav.clone(), None] {
        f.cfg.nav = nav;
        let val: Val = f.cfg.into_val(&f.env);
        assert_eq!(
            ScVal::try_from(&f.cfg).unwrap(),
            ScVal::try_from_val(&f.env, &val).unwrap()
        );
    }
}

#[test]
fn crypto_without_nav_or_snapshot_uses_fresh_median_then_bounded_fallback() {
    let mut f = Fixture::new();
    f.asset = Asset::Other(symbol_short!("XLM"));
    f.cfg.nav = None;
    f.cfg.attesters = Vec::new(&f.env);
    f.cfg.min_attesters = 0;
    f.cfg.thresholds.min_sources = 2;
    f.cfg.thresholds.max_fallback_age_secs = 600;
    f.add_redstone();
    f.configure();
    let c = f.client();
    let a = &f.asset;
    f.check(State::Halt, SOURCES_LOW);
    f.red(PAR + 20 * BP);
    let normal = c.refresh(a);
    assert_eq!((normal.state, normal.reasons), (State::Normal, 0));
    assert_eq!((normal.sources_fresh, normal.sources_total), (2, 2));
    assert_eq!((normal.nav_usd, normal.price), (None, PAR + 10 * BP));

    f.price(PAR / 2);
    for age in [61, 600] {
        f.env.ledger().set_timestamp(NOW + age);
        let r = c.refresh(a);
        assert_eq!(
            (r.state, r.reasons),
            (State::Caution, SOURCES_LOW | FALLBACK_PRICE)
        );
        assert_eq!((r.sources_fresh, r.median), (1, Some(PAR / 2)));
        assert_eq!(r.price, normal.price);
        assert_eq!(c.lastprice(a).unwrap().price, normal.price);
    }
    f.env.ledger().set_timestamp(NOW + 601);
    assert_eq!(c.refresh(a).state, State::Halt);
    assert_eq!(c.lastprice(a), None);
}

#[test]
fn nav_and_snapshot_requirements_are_independent() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    let mut cfg = f.cfg.clone();
    cfg.nav = None;
    c.set_asset(a, &cfg);
    f.price(2 * PAR);
    assert_eq!(f.check(State::Normal, 0).nav_usd, None);
    assert_eq!(
        c.try_publish_nav(a, &f.publisher(), &PAR, &NOW),
        Err(Ok(Error::InvalidData.into()))
    );
    assert_eq!(
        c.try_revoke_publisher(a, &f.publisher()),
        Err(Ok(Error::InvalidData.into()))
    );
    let mut thin = snapshot(NOW);
    thin.trades_24h = 0;
    c.post_snapshot(a, &f.attester(), &thin);
    assert_eq!(
        f.check(State::Caution, THIN_MARKET | FALLBACK_PRICE).price,
        PAR
    );

    cfg.nav = f.cfg.nav.clone();
    cfg.attesters = Vec::new(&f.env);
    assert_eq!(
        c.try_set_asset(a, &cfg),
        Err(Ok(Error::InvalidConfig.into()))
    );
    cfg.min_attesters = 0;
    c.set_asset(a, &cfg);
    f.check(State::Caution, NAV_STALE | FALLBACK_PRICE);
    assert_eq!(
        c.try_post_snapshot(a, &f.attester(), &thin),
        Err(Ok(Error::InvalidData.into()))
    );
    c.publish_nav(a, &f.publisher(), &PAR, &NOW);
    f.check(State::Halt, NAV_DEVIATION | FALLBACK_PRICE);
}

#[test]
fn disabling_nav_preserves_source_agreement_window() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    f.price(PAR + 200 * BP);
    let mut thin = snapshot(NOW);
    thin.trades_24h = 0;
    c.post_snapshot(a, &f.attester(), &thin);
    let old = c.status(a);
    assert_eq!(old.price, PAR + 100 * BP);
    assert_eq!(old.reasons, NAV_DEVIATION | THIN_MARKET);
    c.finalize_setup();
    let mut cfg = f.cfg.clone();
    cfg.nav = None;
    cfg.attesters = Vec::new(&f.env);
    cfg.min_attesters = 0;
    c.set_asset(a, &cfg);
    f.env.ledger().set_timestamp(NOW + 600);
    c.execute(&Action::Configure(a.clone()));
    let r = c.status(a);
    assert_eq!((r.state, r.price, r.nav_usd), (State::Caution, PAR, None));
    assert_eq!(r.reasons, SOURCE_CHANGE | FALLBACK_PRICE);
    f.price(PAR);
    for i in 0..WINDOW / 300 {
        f.env.ledger().set_timestamp(NOW + 600 + i * 300);
        assert_eq!(c.refresh(a).reasons, SOURCE_CHANGE | FALLBACK_PRICE);
    }
    f.env.ledger().set_timestamp(NOW + 600 + WINDOW);
    assert_eq!(c.refresh(a).state, State::Normal);
}

#[test]
fn dispersion_is_strict() {
    let mut f = Fixture::ready();
    f.mixed();
    f.red(PAR);
    f.chain(PAR + 50 * BP);
    f.check(State::Normal, 0);
    f.chain(PAR + 50 * BP + 1);
    f.check(State::Caution, DISPERSION);
}

#[test]
fn missing_and_stale_nav() {
    let mut f = Fixture::new();
    f.cfg.nav.as_mut().unwrap().max_age_secs = 60;
    f.configure();
    f.client()
        .post_snapshot(&f.asset, &f.attester(), &snapshot(NOW));
    assert_eq!(f.check(State::Halt, NAV_STALE).price, 0);
    assert_eq!(f.client().lastprice(&f.asset), None);
    f.client().publish_nav(&f.asset, &f.publisher(), &PAR, &NOW);
    f.env.ledger().set_timestamp(NOW + 60);
    f.check(State::Normal, 0);
    f.env.ledger().set_timestamp(NOW + 61);
    f.check(State::Caution, NAV_STALE);
    f.env.ledger().set_timestamp(NOW + 3 * DAY + 1);
    f.check(State::Halt, NAV_STALE | FALLBACK_PRICE);
}

#[test]
fn mxn_nav_uses_fresh_fx_median() {
    let mut f = Fixture::new();
    f.cfg.nav.as_mut().unwrap().quote = Quote::Fx;
    f.cfg.fx = vec![
        &f.env,
        sep(&f.oracle, symbol_short!("MXN"), 60),
        sep(&f.oracle, symbol_short!("MXN2"), 60),
    ];
    f.configure();
    f.client()
        .publish_nav(&f.asset, &f.publisher(), &(2000 * SCALE), &NOW);
    f.client()
        .post_snapshot(&f.asset, &f.attester(), &snapshot(NOW));
    assert_eq!(f.check(State::Halt, FX_STALE).nav_usd, None);
    f.feed(symbol_short!("MXN"), 4 * SCALE / 100, NOW);
    f.feed(symbol_short!("MXN2"), 6 * SCALE / 100, NOW);
    f.env.ledger().set_timestamp(NOW + 60);
    assert_eq!(f.check(State::Normal, 0).nav_usd, Some(PAR));
    f.client().refresh(&f.asset);
    f.env.ledger().set_timestamp(NOW + 61);
    assert_eq!(
        f.check(State::Caution, FX_STALE | FALLBACK_PRICE).price,
        PAR
    );
}

#[test]
fn nav_thresholds_clamp_both_sides_then_halt() {
    let f = Fixture::ready();
    for sign in [-1, 1] {
        let bound = PAR + sign * 100 * BP;
        f.price(bound);
        assert_eq!(f.check(State::Normal, 0).price, bound);
        f.price(bound + sign);
        assert_eq!(f.check(State::Caution, NAV_DEVIATION).price, bound);
        f.price(PAR + sign * 500 * BP);
        assert_eq!(f.check(State::Caution, NAV_DEVIATION).price, bound);
        f.price(PAR + sign * (500 * BP + 1));
        f.check(State::Halt, NAV_DEVIATION | FALLBACK_PRICE);
    }
}

#[test]
fn nav_jump_prorates_partial_days() {
    for (elapsed, allowance) in [(DAY / 2, 20), (2 * DAY, 50)] {
        for extra in [0, 1] {
            let f = Fixture::ready();
            f.env.ledger().set_timestamp(NOW + elapsed);
            f.client().publish_nav(
                &f.asset,
                &f.publisher(),
                &(PAR - allowance * BP - extra),
                &(NOW + elapsed),
            );
            if extra == 0 {
                f.check(State::Normal, 0);
            } else {
                f.check(State::Caution, NAV_JUMP);
            }
        }
    }
}

#[test]
fn change_of_quote_requires_new_nav() {
    let mut f = Fixture::ready();
    f.cfg.nav.as_mut().unwrap().quote = Quote::Fx;
    f.cfg.fx = vec![&f.env, sep(&f.oracle, symbol_short!("MXN"), 60)];
    f.feed(symbol_short!("MXN"), SCALE / 20, NOW);
    f.configure();
    assert_eq!(
        f.check(State::Caution, NAV_STALE | FALLBACK_PRICE).nav_usd,
        None
    );
    f.env.ledger().set_timestamp(NOW + 1);
    f.client()
        .publish_nav(&f.asset, &f.publisher(), &(2000 * SCALE), &(NOW + 1));
    f.check(State::Normal, 0);
}

#[test]
fn closed_move_uses_last_normal_and_utc_open_interval() {
    let mut f = Fixture::ready();
    f.cfg.schedule.always_open = false;
    f.configure();
    f.client().refresh(&f.asset);
    f.price(PAR + 41 * BP);
    f.check(State::Normal, 0);
    f.env.ledger().set_timestamp(NOW + 8 * 3600 - 1);
    f.check(State::Normal, 0);
    f.env.ledger().set_timestamp(NOW + 8 * 3600);
    f.check(State::Caution, CLOSED_MARKET_MOVE);
    f.client().refresh(&f.asset);
    f.env.ledger().set_timestamp(NOW + DAY - 1);
    f.check(State::Caution, CLOSED_MARKET_MOVE);
    f.env.ledger().set_timestamp(NOW + DAY);
    f.check(State::Normal, 0);
    f.env.ledger().set_timestamp(NOW + 5 * DAY);
    f.check(State::Caution, CLOSED_MARKET_MOVE);
    f.price(PAR + 40 * BP);
    f.check(State::Normal, 0);
    f.price(PAR - 41 * BP);
    f.check(State::Caution, CLOSED_MARKET_MOVE);
    f.cfg.schedule.always_open = true;
    f.configure();
    f.check(State::Normal, 0);
}

#[test]
fn missing_and_stale_snapshot() {
    let mut f = Fixture::new();
    f.cfg.thresholds.snapshot_max_age_secs = 300;
    f.configure();
    f.client().publish_nav(&f.asset, &f.publisher(), &PAR, &NOW);
    f.check(State::Caution, SNAPSHOT_STALE);
    f.client()
        .post_snapshot(&f.asset, &f.attester(), &snapshot(NOW));
    f.env.ledger().set_timestamp(NOW + 300);
    f.check(State::Normal, 0);
    f.env.ledger().set_timestamp(NOW + 301);
    f.check(State::Caution, SNAPSHOT_STALE);
}

#[test]
fn volume_and_trade_minimums_are_inclusive() {
    let f = Fixture::ready();
    f.check(State::Normal, 0);
    let mut s = snapshot(NOW);
    s.volume_24h_usd -= 1;
    f.client().post_snapshot(&f.asset, &f.attester(), &s);
    f.check(State::Caution, THIN_MARKET);
    s.volume_24h_usd += 1;
    s.trades_24h -= 1;
    f.client().post_snapshot(&f.asset, &f.attester(), &s);
    f.check(State::Caution, THIN_MARKET);
}

#[test]
fn sac_freeze_and_reauthorization() {
    let mut f = Fixture::ready();
    let sac = f.env.register_stellar_asset_contract_v2(f.admin.clone());
    sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    let holder = Address::generate(&f.env);
    let token = StellarAssetClient::new(&f.env, &sac.address());
    token.mint(&holder, &100);
    f.cfg.token = Some(sac.address());
    f.cfg.watch_holders = vec![&f.env, Address::generate(&f.env), holder.clone()];
    f.configure();
    f.check(State::Normal, 0);
    token.set_authorized(&holder, &false);
    f.check(State::Halt, ISSUER_FREEZE | FALLBACK_PRICE);
    token.set_authorized(&holder, &true);
    f.check(State::Normal, 0);
}

#[test]
fn issuer_and_admin_flags_combine_with_challenge() {
    let f = Fixture::ready();
    let c = f.client();
    c.issuer_flag(&f.asset, &IssuerFlag::Frozen);
    f.check(State::Halt, ISSUER_FREEZE | FALLBACK_PRICE);
    c.issuer_flag(&f.asset, &IssuerFlag::RedemptionsPaused);
    f.check(State::Halt, REDEMPTIONS_PAUSED | FALLBACK_PRICE);
    assert_eq!(c.status(&f.asset), f.evaluate());
    c.set_challenge_flag(&f.asset, &true);
    c.admin_halt(&f.asset, &true);
    f.check(
        State::Halt,
        REDEMPTIONS_PAUSED | CHALLENGED | ADMIN_HALT | FALLBACK_PRICE,
    );
    c.clear_issuer(&f.asset);
    c.set_challenge_flag(&f.asset, &false);
    f.check(State::Halt, ADMIN_HALT | FALLBACK_PRICE);
    c.admin_halt(&f.asset, &false);
    f.check(State::Normal, 0);
}

#[test]
fn permissionless_refresh_and_recovery_emit_transitions_only() {
    let f = Fixture::ready();
    let c = f.client();
    f.price(PAR + 101 * BP);
    f.env.set_auths(&[]);
    let report = c.refresh(&f.asset);
    assert_eq!(
        (report.state, report.reasons),
        (State::Caution, NAV_DEVIATION)
    );
    assert_eq!(f.env.events().all().events().len(), 1);
    c.refresh(&f.asset);
    assert!(f.env.events().all().events().is_empty());
    f.price(PAR);
    f.check(State::Normal, 0);
    assert_eq!(c.status(&f.asset), report);
    assert_eq!(c.refresh(&f.asset).state, State::Normal);
    assert_eq!(f.env.events().all().events().len(), 1);
    assert_eq!(c.status(&f.asset).state, State::Normal);
}

#[test]
fn sep40_history_skips_halts_and_replaces_same_bucket() {
    let f = Fixture::new();
    let c = f.client();
    let a = &f.asset;
    assert_eq!(c.base(), Asset::Other(symbol_short!("USD")));
    assert_eq!(
        (c.decimals(), c.resolution(), c.last_timestamp()),
        (14, 300, 0)
    );
    assert_eq!(c.lastprice(a), None);
    assert_eq!(c.prices(a, &1), None);
    assert_eq!(c.try_status(a), Err(Ok(Error::NoRound.into())));
    c.publish_nav(a, &f.publisher(), &PAR, &NOW);
    c.post_snapshot(a, &f.attester(), &snapshot(NOW));
    let first = PriceData {
        price: PAR,
        timestamp: NOW,
    };
    assert_eq!(c.lastprice(a), Some(first.clone()));
    f.env.ledger().set_timestamp(NOW + 329);
    f.price(PAR + 200 * BP);
    let caution = c.refresh(a);
    let second = PriceData {
        price: PAR + 100 * BP,
        timestamp: NOW + 300,
    };
    assert_eq!(caution.state, State::Caution);
    assert_eq!(c.price(a, &(NOW + 300)), Some(second.clone()));
    assert_eq!(c.price(a, &(NOW + 329)), Some(second.clone()));
    assert_eq!(
        c.prices(a, &2),
        Some(vec![&f.env, second.clone(), first.clone()])
    );
    f.env.ledger().set_timestamp(NOW + 600);
    c.admin_halt(a, &true);
    let halt = c.refresh(a);
    assert_eq!(halt.state, State::Halt);
    assert_eq!(halt.price, second.price);
    assert_eq!(halt.reasons, ADMIN_HALT | NAV_DEVIATION | FALLBACK_PRICE);
    assert_eq!(c.lastprice(a), None);
    assert_eq!(c.price(a, &(NOW + 600)), None);
    assert_eq!(c.last_timestamp(), NOW + 600);
    assert_eq!(c.prices(a, &1), None);
    assert_eq!(c.prices(a, &3), Some(vec![&f.env, second, first]));
    c.admin_halt(a, &false);
    f.price(PAR);
    c.refresh(a);
    assert_eq!(c.prices(a, &u32::MAX).unwrap().len(), 3);
    assert_eq!(c.lastprice(a).unwrap().price, PAR);
    c.admin_halt(a, &true);
    assert_eq!(c.refresh(a).price, PAR);
    assert_eq!(c.lastprice(a), None);
}

#[test]
fn retains_64_distinct_rounds_per_asset() {
    let f = Fixture::ready();
    let c = f.client();
    let other = Asset::Other(symbol_short!("OTHER"));
    c.set_asset(&other, &f.cfg);
    f.configure();
    assert_eq!(c.assets(), vec![&f.env, f.asset.clone(), other.clone()]);
    c.publish_nav(&other, &f.publisher(), &PAR, &NOW);
    c.refresh(&other);
    for n in 0..65 {
        f.env.ledger().set_timestamp(NOW + 300 * n);
        c.refresh(&f.asset);
    }
    assert_eq!(c.price(&f.asset, &NOW), None);
    assert_eq!(c.prices(&f.asset, &100).unwrap().len(), 64);
    assert_eq!(c.price(&other, &NOW).unwrap().price, PAR);
}

#[test]
fn every_privileged_write_rejects_missing_auth() {
    let f = Fixture::new();
    let c = f.client();
    let a = &f.asset;
    f.env.set_auths(&[]);
    assert!(c.try_set_asset(a, &f.cfg).is_err());
    assert!(c.try_set_guardian(&f.attester()).is_err());
    assert!(c.try_propose_admin(&f.publisher()).is_err());
    assert!(c.try_finalize_setup().is_err());
    assert!(c.try_clear_issuer(a).is_err());
    assert!(c.try_revoke_publisher(a, &f.publisher()).is_err());
    assert!(c.try_revoke_attester(a, &f.attester()).is_err());
    assert!(c.try_publish_nav(a, &f.publisher(), &PAR, &NOW).is_err());
    assert!(c
        .try_post_snapshot(a, &f.attester(), &snapshot(NOW))
        .is_err());
    assert!(c.try_issuer_flag(a, &IssuerFlag::Frozen).is_err());
    assert!(c.try_admin_halt(a, &true).is_err());
    assert!(c.try_set_challenge_flag(a, &true).is_err());
    f.check(State::Halt, NAV_STALE | SNAPSHOT_STALE);
}

#[test]
fn each_write_requires_its_registered_role() {
    let f = Fixture::new();
    let c = f.client();
    let a = &f.asset;
    let check = |expected: &Address, event_count| {
        let auths = f.env.auths();
        assert_eq!(auths.len(), 1);
        assert_eq!(&auths[0].0, expected);
        assert_eq!(f.env.events().all().events().len(), event_count);
    };
    f.env.register(Guard, (&f.admin, &f.guardian, &600u64));
    check(&f.admin, 1);
    c.set_asset(a, &f.cfg);
    check(&f.admin, 1);
    c.publish_nav(a, &f.publisher(), &PAR, &NOW);
    check(&f.publisher(), 2);
    c.post_snapshot(a, &f.attester(), &snapshot(NOW));
    check(&f.attester(), 2);
    c.issuer_flag(a, &IssuerFlag::Frozen);
    check(&f.cfg.issuer, 2);
    c.admin_halt(a, &true);
    check(&f.admin, 1);
    c.set_challenge_flag(a, &true);
    check(f.cfg.challenge_contract.as_ref().unwrap(), 1);
}

#[test]
fn rejected_writes_preserve_state() {
    let mut f = Fixture::ready();
    f.cfg.challenge_contract = None;
    f.configure();
    let c = f.client();
    assert_eq!(
        c.try_set_challenge_flag(&f.asset, &true),
        Err(Ok(Error::NoChallengeContract.into()))
    );
    for (price, ts) in [(PAR, NOW + 1), (PAR, NOW - 1), (0, NOW)] {
        assert_eq!(
            c.try_publish_nav(&f.asset, &f.publisher(), &price, &ts),
            Err(Ok(Error::InvalidData.into()))
        );
    }
    for ts in [NOW - 1, NOW + 1] {
        assert_eq!(
            c.try_post_snapshot(&f.asset, &f.attester(), &snapshot(ts)),
            Err(Ok(Error::InvalidData.into()))
        );
    }
    let mut invalid = f.cfg.clone();
    invalid.watch_holders.push_back(f.admin.clone());
    assert_eq!(
        c.try_set_asset(&f.asset, &invalid),
        Err(Ok(Error::InvalidConfig.into()))
    );
    f.check(State::Normal, 0);
}

fn account(env: &Env) -> Address {
    Address::from_str(
        env,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    )
}

#[test]
fn rejects_accounts_in_all_call_targets() {
    let f = Fixture::ready();
    let bad = account(&f.env);
    let reject = |cfg: &AssetConfig| {
        assert_eq!(
            f.client().try_set_asset(&f.asset, cfg),
            Err(Ok(Error::InvalidConfig.into()))
        );
    };
    for source in [
        sep(&bad, symbol_short!("X"), 60).source,
        Source::RedStone(RedStone {
            contract: bad.clone(),
            feed_id: String::from_str(&f.env, "X"),
        }),
        Source::Chainlink(Chainlink {
            contract: bad.clone(),
            data_id: BytesN::from_array(&f.env, &[0; 32]),
            decimals: 8,
        }),
    ] {
        let feed = Feed {
            source,
            max_age_secs: 60,
        };
        let mut cfg = f.cfg.clone();
        cfg.sources.push_back(feed.clone());
        reject(&cfg);
        let mut cfg = f.cfg.clone();
        cfg.fx.push_back(feed);
        reject(&cfg);
    }
    let mut cfg = f.cfg.clone();
    cfg.token = Some(bad);
    reject(&cfg);
    assert_eq!(f.client().refresh(&f.asset).state, State::Normal);
}

#[test]
fn uncallable_targets_cannot_prevent_halt() {
    let mut f = Fixture::ready();
    depth::native_asset(&f.env);
    let bad = account(&f.env);
    let store_config = |cfg: &AssetConfig| {
        // Simulate a configuration stored before address validation.
        f.env.as_contract(&f.guard, || {
            f.env
                .storage()
                .persistent()
                .set(&Key::Config(f.asset.clone()), cfg);
        });
    };
    f.cfg.sources = vec![
        &f.env,
        sep(&bad, symbol_short!("X"), 60),
        sep(&Address::generate(&f.env), symbol_short!("Y"), 60),
    ];
    store_config(&f.cfg);
    assert_eq!(f.evaluate().sources_fresh, 0);
    let r = f.client().refresh(&f.asset);
    assert_eq!((r.state, r.reasons & NO_SOURCES), (State::Halt, NO_SOURCES));
    f.cfg.token = Some(bad);
    f.cfg.watch_holders.push_back(f.admin.clone());
    store_config(&f.cfg);
    assert_ne!(f.client().refresh(&f.asset).reasons & ISSUER_FREEZE, 0);
    assert_eq!(f.client().lastprice(&f.asset), None);
}

#[test]
fn writes_update_stored_round_immediately() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    c.refresh(a);
    let check = |state, price| {
        assert_eq!(c.status(a).state, state);
        assert_eq!(c.status(a), f.evaluate());
        assert_eq!(c.lastprice(a).map(|p| p.price), price);
    };
    c.admin_halt(a, &true);
    check(State::Halt, None);
    c.admin_halt(a, &false);
    assert_ne!(c.status(a).reasons & REFRESH_REQUIRED, 0);
    c.refresh(a);
    check(State::Normal, Some(PAR));
    c.issuer_flag(a, &IssuerFlag::Frozen);
    check(State::Halt, None);
    c.clear_issuer(a);
    assert_ne!(c.status(a).reasons & REFRESH_REQUIRED, 0);
    c.refresh(a);
    check(State::Normal, Some(PAR));
    c.set_challenge_flag(a, &true);
    check(State::Caution, Some(PAR));
    c.set_challenge_flag(a, &false);
    assert_ne!(c.status(a).reasons & REFRESH_REQUIRED, 0);
    c.refresh(a);
    check(State::Normal, Some(PAR));
    f.env.ledger().set_timestamp(NOW + 300);
    f.price(PAR + BP);
    let mut thin = snapshot(NOW + 300);
    thin.trades_24h = 0;
    c.post_snapshot(a, &f.attester(), &thin);
    check(State::Caution, Some(PAR + BP));
    c.publish_nav(a, &f.publisher(), &(2 * PAR), &(NOW + 300));
    check(State::Caution, Some(PAR + BP));
    assert_eq!(c.status(a).reasons, THIN_MARKET | NAV_JUMP);
}

#[test]
fn missing_nav_band_never_serves_unchecked_median() {
    let mut f = Fixture::new();
    f.cfg.nav.as_mut().unwrap().quote = Quote::Fx;
    f.cfg.fx = vec![&f.env, sep(&f.oracle, symbol_short!("MXN"), 60)];
    f.configure();
    let c = f.client();
    let a = &f.asset;
    f.price(10 * PAR);
    c.post_snapshot(a, &f.attester(), &snapshot(NOW));
    c.refresh(a);
    f.check(State::Halt, NAV_STALE | FX_STALE);
    assert_eq!(c.lastprice(a), None);
    c.publish_nav(a, &f.publisher(), &(2000 * SCALE), &NOW);
    f.check(State::Halt, FX_STALE);
    assert_eq!(c.lastprice(a), None);
    f.price(PAR);
    f.feed(symbol_short!("MXN"), SCALE / 20, NOW);
    assert_eq!(c.refresh(a).state, State::Normal);
    f.price(PAR + 200 * BP);
    assert_eq!(c.refresh(a).price, PAR + 100 * BP);
    f.env.ledger().set_timestamp(NOW + 61);
    f.price(10 * PAR);
    let r = c.refresh(a);
    assert_eq!(
        (r.state, r.reasons),
        (State::Caution, FX_STALE | FALLBACK_PRICE)
    );
    assert_eq!((r.median, r.price), (Some(10 * PAR), PAR));
    assert_eq!(c.lastprice(a).unwrap().price, PAR);
}

#[test]
fn closed_refreshes_keep_last_open_normal_reference() {
    let mut f = Fixture::ready();
    f.cfg.schedule.always_open = false;
    f.configure();
    let c = f.client();
    c.refresh(&f.asset);
    f.env.ledger().set_timestamp(9 * DAY);
    f.price(PAR + 39 * BP);
    assert_eq!(c.refresh(&f.asset).state, State::Normal);
    f.env.ledger().set_timestamp(9 * DAY + 300);
    f.price(PAR + 78 * BP);
    let r = c.refresh(&f.asset);
    assert_eq!((r.state, r.reasons), (State::Caution, CLOSED_MARKET_MOVE));
}

#[test]
fn deployment_sets_admin_atomically() {
    let f = Fixture::new();
    let id = f.env.register(Guard, (&f.admin, &f.guardian, &600u64));
    use soroban_sdk::IntoVal;
    let attacker = Address::generate(&f.env);
    assert!(f
        .env
        .try_invoke_contract::<(), soroban_sdk::Error>(
            &id,
            &symbol_short!("init"),
            (attacker,).into_val(&f.env),
        )
        .is_err());
    let c = GuardClient::new(&f.env, &id);
    c.set_asset(&f.asset, &f.cfg);
    assert_eq!(f.env.auths()[0].0, f.admin);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn constructor_requires_admin_auth() {
    let f = Fixture::new();
    let hash = f.env.upload(Guard);
    f.env.set_auths(&[]);
    f.env.as_contract(&f.oracle, || {
        f.env
            .deployer()
            .with_current_contract([0; 32])
            .deploy_contract(
                soroban_sdk::ContractExecutable::Wasm(hash),
                (&f.admin, &f.guardian, &600u64),
            );
    });
}

#[test]
fn writes_and_refresh_extend_storage_ttl() {
    use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
    let f = Fixture::new();
    let a = &f.asset;
    let c = f.client();
    let target = 60 * 17_280;
    let check = |keys: &[Key]| {
        f.env.as_contract(&f.guard, || {
            assert_eq!(f.env.storage().instance().get_ttl(), target);
            for key in keys {
                assert_eq!(f.env.storage().persistent().get_ttl(key), target);
            }
        });
    };
    check(&[Key::Assets, Key::Config(a.clone())]);
    c.publish_nav(a, &f.publisher(), &PAR, &NOW);
    c.post_snapshot(a, &f.attester(), &snapshot(NOW));
    f.env.ledger().set_timestamp(NOW + 1);
    c.publish_nav(a, &f.publisher(), &PAR, &(NOW + 1));
    c.admin_halt(a, &false);
    c.clear_issuer(a);
    c.set_challenge_flag(a, &false);
    let keys = [
        Key::Assets,
        Key::LastOpenNormal(a.clone()),
        Key::Halted(a.clone()),
        Key::Issuer(a.clone()),
        Key::Challenged(a.clone()),
        Key::Config(a.clone()),
        Key::Nav(a.clone()),
        Key::Count(a.clone()),
        Key::Votes(a.clone()),
        Key::Snapshot(a.clone()),
        Key::Latest(a.clone()),
        Key::History(a.clone()),
        Key::LastNormal(a.clone()),
        Key::LastUsable(a.clone()),
    ];
    check(&keys);
    f.env.ledger().set_sequence_number(target / 2 + 1);
    c.refresh(a);
    check(&keys);
}

#[test]
fn price_rounds_down_within_bucket() {
    let f = Fixture::ready();
    let c = f.client();
    c.refresh(&f.asset);
    for offset in [1, 17, 299] {
        assert_eq!(c.price(&f.asset, &(NOW + offset)).unwrap().timestamp, NOW);
    }
    assert_eq!(c.price(&f.asset, &(NOW + 300)), None);
}

#[test]
fn overnight_session_uses_opening_weekday() {
    let mut f = Fixture::ready();
    f.client().refresh(&f.asset);
    f.cfg.schedule = Schedule {
        always_open: false,
        weekday_mask: 1 << 6,
        open_minute: 1320,
        close_minute: 120,
    };
    f.configure();
    f.price(PAR + 41 * BP);
    for (time, reasons) in [
        (10 * DAY + 22 * 3600 - 1, CLOSED_MARKET_MOVE),
        (10 * DAY + 22 * 3600, 0),
        (11 * DAY, 0),
        (11 * DAY + 2 * 3600, CLOSED_MARKET_MOVE),
        (11 * DAY + 22 * 3600, CLOSED_MARKET_MOVE),
    ] {
        f.env.ledger().set_timestamp(time);
        assert_eq!(f.evaluate().reasons, reasons);
    }
}

#[test]
fn round_at_keeps_bucket_state_and_reasons_across_recovery() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    assert_eq!(c.round_at(a, &(NOW - 1)), None);
    f.price(PAR + 200 * BP);
    c.refresh(a);
    f.env.ledger().set_timestamp(NOW + 300);
    c.admin_halt(a, &true);
    f.env.ledger().set_timestamp(NOW + 600);
    f.price(PAR);
    c.admin_halt(a, &false);
    c.refresh(a);
    assert_eq!(
        c.round_at(a, &(NOW + 299)),
        Some(GuardRound {
            price: PAR + 100 * BP,
            state: State::Caution,
            reasons: NAV_DEVIATION,
            timestamp: NOW,
        })
    );
    let halted = c.round_at(a, &(NOW + 301)).unwrap();
    assert_eq!((halted.state, halted.price), (State::Halt, 0));
    assert_eq!(halted.reasons, ADMIN_HALT | NAV_DEVIATION | FALLBACK_PRICE);
    assert_eq!(c.price(a, &(NOW + 301)), None);
    assert_eq!(
        c.round_at(a, &(NOW + 600)),
        Some(GuardRound {
            price: PAR,
            state: State::Normal,
            reasons: 0,
            timestamp: NOW + 600,
        })
    );
}

#[test]
fn stolen_admin_key_waits_and_guardian_cancels() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    c.finalize_setup();
    let mut cfg = f.cfg.clone();
    cfg.thresholds.nav_dev_caution_bps = 300;
    cfg.nav.as_mut().unwrap().publishers = vec![&f.env, f.admin.clone()];
    let action = Action::Configure(a.clone());
    c.set_asset(a, &cfg);
    assert_eq!(c.proposal(&action).unwrap().eta, NOW + 600);
    f.price(PAR + 200 * BP);
    f.check(State::Caution, NAV_DEVIATION);
    f.env.ledger().set_timestamp(NOW + 599);
    assert!(c.try_publish_nav(a, &f.admin, &PAR, &(NOW + 599)).is_err());
    assert_eq!(c.try_execute(&action), Err(Ok(Error::TooEarly.into())));
    c.cancel(&action);
    assert_eq!(f.env.auths()[0].0, f.guardian);
    f.env.ledger().set_timestamp(NOW + 600);
    assert_eq!(c.try_execute(&action), Err(Ok(Error::NoProposal.into())));
    c.set_asset(a, &cfg);
    f.env.ledger().set_timestamp(NOW + 1200);
    f.env.set_auths(&[]);
    c.execute(&action);
    // The looser band cannot restore NORMAL before the window completes.
    assert_eq!(
        f.check(State::Caution, SOURCE_CHANGE | FALLBACK_PRICE)
            .price,
        PAR
    );
    assert!(c.try_execute(&action).is_err());
}

#[test]
fn stolen_admin_key_source_swap_requires_continuous_agreement() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    c.finalize_setup();
    let mut cfg = f.cfg.clone();
    cfg.sources = vec![&f.env, sep(&f.oracle, symbol_short!("FAKE"), 10 * DAY)];
    cfg.thresholds.nav_dev_caution_bps = 100_000;
    cfg.thresholds.nav_dev_halt_bps = 100_000;
    f.feed(symbol_short!("FAKE"), PAR * 10, NOW);
    c.set_asset(a, &cfg);
    assert_eq!(c.refresh(a).price, PAR);
    f.env.ledger().set_timestamp(NOW + 600);
    c.execute(&Action::Configure(a.clone()));
    assert_eq!(c.status(a).state, State::Caution);
    let r = c.refresh(a);
    assert_eq!(
        (r.price, r.state, r.median),
        (PAR, State::Caution, Some(10 * PAR))
    );
    assert_ne!(r.reasons & SOURCE_CHANGE, 0);
    f.feed(symbol_short!("FAKE"), PAR, NOW);
    c.refresh(a);
    let start = NOW + 600 + WINDOW;
    f.env.ledger().set_timestamp(start);
    assert_eq!(c.refresh(a).state, State::Caution);
    for i in 1..=WINDOW / 300 {
        f.env.ledger().set_timestamp(start + i * 300);
        let expected = if i * 300 == WINDOW {
            State::Normal
        } else {
            State::Caution
        };
        assert_eq!(c.refresh(a).state, expected);
    }
}

#[test]
fn stolen_admin_key_cannot_prequeue_recovery_or_skip_acceptance() {
    let f = Fixture::ready();
    let a = &f.asset;
    let c = f.client();
    let next = Address::generate(&f.env);
    c.finalize_setup();
    c.admin_halt(a, &false);
    c.guardian_halt(a);
    c.propose_admin(&next);
    assert_eq!(c.try_accept_admin(), Err(Ok(Error::TooEarly.into())));
    c.set_guardian(&next);
    f.env.ledger().set_timestamp(NOW + 600);
    assert!(c.try_execute(&Action::Unhalt(a.clone())).is_err());
    assert!(c.try_execute(&Action::Admin).is_err());
    f.env.set_auths(&[]);
    assert!(c.try_accept_admin().is_err());
    f.env.mock_all_auths();
    c.accept_admin();
    assert_eq!(f.env.auths()[0].0, next);
    assert!(c.proposal(&Action::Guardian).is_none());
    c.admin_halt(a, &false);
    assert_eq!(f.env.auths()[0].0, next);
    assert!(c.try_execute(&Action::Unhalt(a.clone())).is_err());
    assert_eq!(c.refresh(a).state, State::Halt);
    f.env.ledger().set_timestamp(NOW + 1200);
    c.execute(&Action::Unhalt(a.clone()));
    assert_eq!(c.refresh(a).state, State::Normal);
}

#[test]
fn stolen_nav_publisher_key_replay_and_staircase_stay_bounded() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    for (i, bps) in [394, 394, 10, 20, 30].iter().enumerate() {
        let ts = NOW + i as u64 + 1;
        f.env.ledger().set_timestamp(ts);
        let price = PAR + bps * BP;
        c.publish_nav(a, &f.publisher(), &price, &ts);
        let r = c.status(a);
        if *bps != 10 {
            assert_eq!((r.state, r.reasons), (State::Caution, NAV_JUMP));
            assert_eq!(c.pending_nav(a).unwrap().price, price);
        } else {
            assert!(c.pending_nav(a).is_none());
        }
        assert_eq!(r.nav_usd, Some(if i < 2 { PAR } else { PAR + 10 * BP }));
        assert_eq!(r.price, PAR);
    }
    let ts = NOW + WINDOW + 3;
    f.env.ledger().set_timestamp(ts);
    c.publish_nav(a, &f.publisher(), &(PAR + 39 * BP), &ts);
    assert_eq!(f.check(State::Normal, 0).nav_usd, Some(PAR + 39 * BP));
}

#[test]
fn stolen_nav_publisher_key_cannot_reuse_quorum_votes() {
    let mut f = Fixture::new();
    let second = Address::generate(&f.env);
    let nav = f.cfg.nav.as_mut().unwrap();
    nav.publishers.push_back(second.clone());
    nav.nav_quorum = 2;
    nav.max_age_secs = 60;
    f.configure();
    let c = f.client();
    let a = &f.asset;
    c.post_snapshot(a, &f.attester(), &snapshot(NOW));
    c.publish_nav(a, &f.publisher(), &(PAR * 10), &NOW);
    assert_eq!(c.status(a).nav_usd, None);
    f.env.ledger().set_timestamp(NOW + 61);
    c.publish_nav(a, &second, &(PAR + BP), &(NOW + 61));
    assert_eq!(c.status(a).nav_usd, None);
    c.publish_nav(a, &f.publisher(), &(PAR - BP), &(NOW + 61));
    f.check(State::Normal, 0);
    for t in [62, 63] {
        f.env.ledger().set_timestamp(NOW + t);
        c.publish_nav(a, &f.publisher(), &(10 * PAR), &(NOW + t));
        assert_eq!(f.check(State::Normal, 0).nav_usd, Some(PAR));
        assert!(c.pending_nav(a).is_none());
    }
}

#[test]
fn stolen_attester_key_cannot_outvote_thin_market() {
    let mut f = Fixture::ready();
    let second = Address::generate(&f.env);
    f.cfg.attesters.push_back(second.clone());
    f.cfg.min_attesters = 2;
    f.cfg.thresholds.snapshot_max_age_secs = 30;
    f.configure();
    let c = f.client();
    let a = &f.asset;
    let mut honest = snapshot(NOW);
    honest.depth_usd = 1;
    honest.trades_24h = 0;
    c.post_snapshot(a, &second, &honest);
    let mut fake = snapshot(NOW);
    fake.volume_24h_usd = i128::MAX;
    fake.depth_usd = i128::MAX;
    for t in [0, 30, 31] {
        f.env.ledger().set_timestamp(NOW + t);
        fake.ts = NOW + t;
        c.post_snapshot(a, &f.attester(), &fake);
        f.check(
            State::Caution,
            if t <= 30 { THIN_MARKET } else { SNAPSHOT_STALE },
        );
        if t <= 30 {
            f.env.as_contract(&f.guard, || {
                let s = observations::snapshot(&f.env, a, &f.cfg).unwrap();
                assert_eq!(
                    (s.volume_24h_usd, s.depth_usd, s.trades_24h),
                    (honest.volume_24h_usd, 1, 0)
                );
            });
        }
    }
}

#[test]
fn stolen_guardian_key_can_only_cancel_halt_or_revoke() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    c.finalize_setup();
    f.configure();
    c.revoke_publisher(a, &f.publisher());
    assert_eq!(f.env.auths()[0].0, f.guardian);
    assert!(c.proposal(&Action::Configure(a.clone())).is_none());
    assert_eq!(c.lastprice(a), None);
    f.env.ledger().set_timestamp(NOW + 1);
    assert!(c
        .try_publish_nav(a, &f.publisher(), &(PAR + BP), &(NOW + 1))
        .is_err());
    c.revoke_attester(a, &f.attester());
    assert_eq!(f.env.auths()[0].0, f.guardian);
    assert!(c
        .try_post_snapshot(a, &f.attester(), &snapshot(NOW))
        .is_err());
    assert_eq!(c.status(a).price, PAR);
    assert_eq!(c.refresh(a).state, State::Halt);
    c.admin_halt(a, &false);
    assert_eq!(f.env.auths()[0].0, f.admin);
    f.env.set_auths(&[]);
    assert!(c.try_guardian_halt(a).is_err());
    assert!(c.try_cancel(&Action::Unhalt(a.clone())).is_err());
}

#[test]
fn stolen_issuer_flagger_key_cannot_clear_halt() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    c.finalize_setup();
    c.issuer_flag(a, &IssuerFlag::Frozen);
    assert!(c.try_issuer_flag(a, &IssuerFlag::None).is_err());
    assert_eq!(c.lastprice(a), None);
    c.clear_issuer(a);
    assert_eq!(f.env.auths()[0].0, f.admin);
    assert_eq!(c.refresh(a).state, State::Halt);
    f.env.ledger().set_timestamp(NOW + 600);
    c.execute(&Action::ClearIssuer(a.clone()));
    assert_eq!(c.refresh(a).state, State::Normal);
}

#[test]
fn invalid_and_duplicate_quorums_are_rejected() {
    let f = Fixture::ready();
    let reject = |cfg: &AssetConfig| {
        assert_eq!(
            f.client().try_set_asset(&f.asset, cfg),
            Err(Ok(Error::InvalidConfig.into()))
        );
    };
    for n in [0, 2] {
        let mut cfg = f.cfg.clone();
        cfg.nav.as_mut().unwrap().nav_quorum = n;
        reject(&cfg);
        let mut cfg = f.cfg.clone();
        cfg.min_attesters = n;
        reject(&cfg);
    }
    let mut cfg = f.cfg.clone();
    cfg.nav
        .as_mut()
        .unwrap()
        .publishers
        .push_back(f.publisher());
    reject(&cfg);
    let mut cfg = f.cfg.clone();
    cfg.attesters.push_back(f.attester());
    reject(&cfg);
}

#[test]
fn fallback_age_expires_even_with_repeated_refreshes() {
    let mut f = Fixture::new();
    f.cfg.nav.as_mut().unwrap().quote = Quote::Fx;
    f.cfg.fx = vec![&f.env, sep(&f.oracle, symbol_short!("FX"), 1)];
    f.cfg.thresholds.max_fallback_age_secs = 600;
    f.configure();
    f.feed(symbol_short!("FX"), SCALE, NOW);
    let c = f.client();
    let a = &f.asset;
    c.publish_nav(a, &f.publisher(), &PAR, &NOW);
    c.post_snapshot(a, &f.attester(), &snapshot(NOW));
    assert_eq!(c.status(a).state, State::Normal);
    for t in [300, 600, 601, 30 * DAY] {
        f.env.ledger().set_timestamp(NOW + t);
        f.price(PAR / 2);
        let r = c.refresh(a);
        assert_ne!(r.reasons & FX_STALE, 0);
        if t <= 600 {
            assert_eq!((r.state, r.price), (State::Caution, PAR));
        } else {
            assert_eq!(r.state, State::Halt);
            assert_eq!(c.lastprice(a), None);
        }
    }
}

#[contract]
struct CountingFeed;

#[contractimpl]
impl CountingFeed {
    pub fn lastprice(env: Env, _asset: Asset) -> Option<PriceData> {
        env.storage()
            .instance()
            .set(&symbol_short!("called"), &true);
        None
    }
    pub fn called(env: Env) -> bool {
        env.storage().instance().has(&symbol_short!("called"))
    }
}

#[test]
fn emergency_writes_never_invoke_sources() {
    let mut f = Fixture::ready();
    let feed = f.env.register(CountingFeed, ());
    f.cfg.sources = vec![&f.env, sep(&feed, symbol_short!("RWA"), DAY)];
    f.configure();
    let counter = CountingFeedClient::new(&f.env, &feed);
    let c = f.client();
    let a = &f.asset;
    c.set_challenge_flag(a, &true);
    assert_eq!(c.status(a).state, State::Caution);
    c.set_challenge_flag(a, &false);
    c.issuer_flag(a, &IssuerFlag::Frozen);
    assert_eq!(c.status(a).state, State::Halt);
    c.admin_halt(a, &true);
    assert_ne!(c.status(a).reasons & ADMIN_HALT, 0);
    assert_eq!(c.lastprice(a), None);
    assert!(!counter.called());
    c.refresh(a);
    assert!(counter.called());
}

#[test]
fn orphaned_challenge_requires_delayed_admin_clear() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    c.finalize_setup();
    c.set_challenge_flag(a, &true);
    let mut cfg = f.cfg.clone();
    cfg.challenge_contract = None;
    c.set_asset(a, &cfg);
    f.env.ledger().set_timestamp(NOW + 600);
    c.execute(&Action::Configure(a.clone()));
    assert!(c.try_set_challenge_flag(a, &false).is_err());
    c.clear_challenge(a);
    assert_eq!(f.env.auths()[0].0, f.admin);
    assert_eq!(c.refresh(a).reasons, CHALLENGED);
    f.env.ledger().set_timestamp(NOW + 1200);
    c.execute(&Action::ClearChallenge(a.clone()));
    assert_eq!(c.refresh(a).state, State::Normal);
}

#[test]
fn source_rotation_needs_an_old_reference_and_checks_each_feed() {
    let f = Fixture::new();
    let c = f.client();
    let a = &f.asset;
    let mut cfg = f.cfg.clone();
    cfg.sources
        .push_back(sep(&f.oracle, symbol_short!("LOW"), 10 * DAY));
    cfg.sources
        .push_back(sep(&f.oracle, symbol_short!("HIGH"), 10 * DAY));
    cfg.thresholds.max_dispersion_bps = 100_000;
    c.finalize_setup();
    c.set_asset(a, &cfg);
    f.env.ledger().set_timestamp(NOW + 600);
    let action = Action::Configure(a.clone());
    assert_eq!(c.try_execute(&action), Err(Ok(Error::NoRound.into())));
    c.publish_nav(a, &f.publisher(), &PAR, &NOW);
    // No NORMAL yet. The old USD NAV supplies the comparison point.
    c.execute(&action);
    f.feed(symbol_short!("LOW"), PAR, NOW);
    f.feed(symbol_short!("HIGH"), 10 * PAR, NOW);
    c.post_snapshot(a, &f.attester(), &snapshot(NOW));
    assert_eq!(c.status(a).median, Some(PAR));
    f.feed(symbol_short!("HIGH"), PAR, NOW);
    for i in 1..=WINDOW / 300 {
        f.env.ledger().set_timestamp(NOW + 600 + i * 300);
        assert_ne!(c.refresh(a).reasons & SOURCE_CHANGE, 0);
    }
    f.env.ledger().set_timestamp(NOW + 600 + WINDOW + 300);
    assert_eq!(c.refresh(a).state, State::Normal);
}

// Review r1: one stolen key out of a quorum of two must change nothing.

fn quorum_two(f: &mut Fixture) -> Address {
    let thief = Address::generate(&f.env);
    let nav = f.cfg.nav.as_mut().unwrap();
    nav.publishers.push_back(thief.clone());
    nav.nav_quorum = 2;
    f.configure();
    let c = f.client();
    c.post_snapshot(&f.asset, &f.attester(), &snapshot(NOW));
    c.publish_nav(&f.asset, &f.publisher(), &PAR, &NOW);
    c.publish_nav(&f.asset, &thief, &PAR, &NOW);
    assert_eq!(c.status(&f.asset).nav_usd, Some(PAR));
    thief
}

#[test]
fn stolen_nav_publisher_key_quorum2_cannot_lift_halt() {
    let mut f = Fixture::new();
    let thief = quorum_two(&mut f);
    let c = f.client();
    let a = &f.asset;
    f.price(PAR + 510 * BP);
    assert_eq!(c.refresh(a).state, State::Halt);
    let t = NOW + DAY;
    f.env.ledger().set_timestamp(t);
    c.publish_nav(a, &f.publisher(), &PAR, &t);
    c.publish_nav(a, &thief, &(PAR + 58 * BP), &t);
    let r = c.status(a);
    assert_eq!((r.state, r.nav_usd), (State::Halt, Some(PAR)));
    assert_ne!(r.reasons & NAV_DISAGREE, 0);
    assert_eq!(c.lastprice(a), None);
}

#[test]
fn stolen_nav_publisher_key_quorum2_cannot_lift_caution() {
    let mut f = Fixture::new();
    let thief = quorum_two(&mut f);
    let c = f.client();
    let a = &f.asset;
    f.price(PAR + 120 * BP);
    let before = c.refresh(a);
    assert_eq!(
        (before.state, before.reasons),
        (State::Caution, NAV_DEVIATION)
    );
    let t = NOW + DAY;
    f.env.ledger().set_timestamp(t);
    c.publish_nav(a, &f.publisher(), &PAR, &t);
    c.publish_nav(a, &thief, &(PAR + 58 * BP), &t);
    let r = c.status(a);
    assert_eq!(
        (r.state, r.nav_usd, r.price),
        (State::Caution, Some(PAR), PAR + 100 * BP)
    );
    assert_eq!(r.reasons, NAV_DEVIATION | NAV_DISAGREE);
    assert!(c.pending_nav(a).is_none());
}

#[test]
fn stolen_nav_publisher_key_quorum2_cannot_walk_nav() {
    let mut f = Fixture::new();
    let thief = quorum_two(&mut f);
    let c = f.client();
    let a = &f.asset;
    for k in 1..=3u64 {
        let t = NOW + DAY * k;
        f.env.ledger().set_timestamp(t);
        f.price(PAR);
        c.publish_nav(a, &f.publisher(), &PAR, &t);
        c.publish_nav(a, &thief, &(PAR + 60 * k as i128 * BP), &t);
        let r = c.status(a);
        assert_eq!(
            (r.state, r.reasons, r.nav_usd),
            (State::Caution, NAV_DISAGREE, Some(PAR))
        );
    }
    // Inside the agreement band the thief moves the median by at most half of it, once.
    for k in 4..=6u64 {
        let t = NOW + DAY * k;
        f.env.ledger().set_timestamp(t);
        f.price(PAR);
        c.publish_nav(a, &f.publisher(), &PAR, &t);
        c.publish_nav(a, &thief, &(PAR + 10 * BP), &t);
        assert_eq!(f.check(State::Normal, 0).nav_usd, Some(PAR + 5 * BP));
    }
}

struct Walk {
    first_caution: u64,
    first_halt: u64,
    // Highest distances above the true value, in thousandths of a percent.
    nav: i128,
    normal_price: i128,
    caution_price: i128,
}

// One stolen NAV key against the deployed tUSTRY limits and its two feeds. The first
// feed is the market at the true value, which grows 1 bp per day. Every three days the
// thief votes 0.1% above the other publisher. That publisher and the second feed
// (NAV plus 0.05%) use either the true value or the NAV the guard accepted last.
// Trading hours are left out.
fn walk(follow_guard: bool) -> Walk {
    let mut f = Fixture::new();
    let second = symbol_short!("SECOND");
    f.cfg
        .sources
        .push_back(sep(&f.oracle, second.clone(), 10 * DAY));
    let nav = f.cfg.nav.as_mut().unwrap();
    nav.max_age_secs = 4 * DAY;
    nav.expected_daily_accrual_bps = 1;
    nav.jump_tolerance_bps = 20;
    f.cfg.thresholds.min_sources = 2;
    f.cfg.thresholds.nav_dev_caution_bps = 50;
    f.cfg.thresholds.nav_dev_halt_bps = 300;
    let thief = quorum_two(&mut f);
    let c = f.client();
    let a = &f.asset;
    let accrued = |p: i128| p + 3 * p / 10_000;
    let above = |value: i128, truth: i128| (value - truth) * 100_000 / truth;
    let (mut truth, mut accepted) = (PAR, PAR);
    let mut w = Walk {
        first_caution: 0,
        first_halt: 0,
        nav: 0,
        normal_price: 0,
        caution_price: 0,
    };
    for k in 1..=130u64 {
        let t = NOW + 3 * DAY * k;
        f.env.ledger().set_timestamp(t);
        truth = accrued(truth);
        let vote = if follow_guard {
            accrued(accepted)
        } else {
            truth
        };
        c.publish_nav(a, &f.publisher(), &vote, &t);
        c.publish_nav(a, &thief, &(vote + vote / 1000), &t);
        accepted = c.status(a).nav_usd.unwrap();
        w.nav = w.nav.max(above(accepted, truth));
        f.price(truth);
        let base = if follow_guard { accepted } else { truth };
        f.feed(second.clone(), base + base / 2000, t);
        c.post_snapshot(a, &f.attester(), &snapshot(t));
        let r = c.refresh(a);
        match r.state {
            State::Normal => w.normal_price = w.normal_price.max(above(r.price, truth)),
            State::Caution => {
                if w.first_caution == 0 {
                    w.first_caution = k;
                }
                w.caution_price = w.caution_price.max(above(r.price, truth));
            }
            State::Halt => {
                assert_eq!(c.lastprice(a), None);
                w.first_halt = k;
                break;
            }
        }
    }
    w
}

#[test]
fn stolen_nav_publisher_key_quorum2_stops_after_one_step_against_own_sources() {
    let w = walk(false);
    assert_eq!((w.first_caution, w.first_halt), (0, 0));
    // The price is lifted by half of the second feed's own 0.05% offset, not by the thief.
    assert_eq!((w.nav, w.normal_price), (50, 25));
}

// What happens when the publisher and the second feed copy the guard's own output.
#[test]
fn stolen_nav_publisher_key_quorum2_walks_the_nav_when_inputs_copy_the_guard() {
    let w = walk(true);
    assert_eq!((w.first_caution, w.first_halt), (20, 123));
    assert_eq!((w.nav, w.normal_price, w.caution_price), (6341, 502, 5809));
}

#[test]
fn stolen_nav_publisher_key_quorum2_cannot_hide_nav_drop() {
    let mut f = Fixture::new();
    let thief = quorum_two(&mut f);
    let c = f.client();
    let a = &f.asset;
    let t = NOW + 10;
    f.env.ledger().set_timestamp(t);
    c.publish_nav(a, &f.publisher(), &(PAR - 500 * BP), &t);
    c.publish_nav(a, &thief, &(PAR + 500 * BP), &t);
    let r = c.status(a);
    assert_eq!(
        (r.state, r.reasons, r.nav_usd),
        (State::Caution, NAV_DISAGREE, Some(PAR))
    );
    assert!(c.pending_nav(a).is_none());
}

#[test]
fn stolen_nav_publisher_key_quorum2_cannot_clear_pending_jump() {
    let mut f = Fixture::new();
    let thief = quorum_two(&mut f);
    let c = f.client();
    let a = &f.asset;
    // An honest 5% drop voted by both publishers is adopted subject to the jump rule.
    let t = NOW + 10;
    f.env.ledger().set_timestamp(t);
    c.publish_nav(a, &f.publisher(), &(PAR - 500 * BP), &t);
    c.publish_nav(a, &thief, &(PAR - 500 * BP), &t);
    let r = c.status(a);
    assert_eq!(
        (r.state, r.reasons, r.nav_usd),
        (State::Caution, NAV_JUMP, Some(PAR))
    );
    assert_eq!(c.pending_nav(a).unwrap().price, PAR - 500 * BP);
    let t = NOW + 20;
    f.env.ledger().set_timestamp(t);
    c.publish_nav(a, &f.publisher(), &(PAR - 500 * BP), &t);
    c.publish_nav(a, &thief, &(PAR + 500 * BP), &t);
    let r = c.status(a);
    assert_eq!(
        (r.state, r.reasons, r.nav_usd),
        (State::Caution, NAV_JUMP | NAV_DISAGREE, Some(PAR))
    );
    assert_eq!(c.pending_nav(a).unwrap().price, PAR - 500 * BP);
}

#[test]
fn stolen_admin_key_cannot_loosen_then_swap_sources() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    let action = Action::Configure(a.clone());
    c.finalize_setup();
    let mut loose = f.cfg.clone();
    loose.thresholds.nav_dev_caution_bps = 100_000;
    loose.thresholds.nav_dev_halt_bps = 100_000;
    c.set_asset(a, &loose);
    f.env.ledger().set_timestamp(NOW + 600);
    f.price(PAR);
    c.execute(&action);
    assert_eq!(c.refresh(a).reasons, SOURCE_CHANGE | FALLBACK_PRICE);
    let mut swap = loose.clone();
    swap.sources = vec![&f.env, sep(&f.oracle, symbol_short!("FAKE"), 10 * DAY)];
    c.set_asset(a, &swap);
    f.env.ledger().set_timestamp(NOW + 1200);
    f.feed(symbol_short!("FAKE"), 5 * PAR, NOW + 1200);
    c.execute(&action);
    let start = NOW + 1200;
    for i in 0..=WINDOW / 300 + 2 {
        let t = start + i * 300;
        f.env.ledger().set_timestamp(t);
        f.feed(symbol_short!("FAKE"), 5 * PAR, t);
        let r = c.refresh(a);
        assert_ne!(r.state, State::Normal);
        assert_ne!(r.price, 5 * PAR);
    }
}

#[test]
fn setup_finalized_is_readable_and_announced() {
    let f = Fixture::ready();
    let c = f.client();
    assert!(!c.setup_finalized());
    c.finalize_setup();
    assert_eq!(f.env.events().all().events().len(), 1);
    assert!(c.setup_finalized());
}

fn band_edge(market: i128, expected: State) {
    let mut f = Fixture::new();
    let thief = quorum_two(&mut f);
    let c = f.client();
    let a = &f.asset;
    for (t, vote) in [(NOW + 3600, PAR), (NOW + 7200, PAR + 10 * BP)] {
        f.env.ledger().set_timestamp(t);
        f.price(market);
        c.publish_nav(a, &f.publisher(), &PAR, &t);
        c.publish_nav(a, &thief, &vote, &t);
        let r = c.status(a);
        assert_eq!(r.nav_usd, Some((PAR + vote) / 2));
        assert_eq!(r.state, expected);
        assert_ne!(r.reasons & NAV_DEVIATION, 0);
        if expected == State::Halt {
            assert_eq!(c.lastprice(a), None);
        } else {
            assert_eq!(r.reasons, NAV_DEVIATION);
            assert_eq!(c.lastprice(a).unwrap().price, PAR + 100 * BP);
        }
    }
}

#[test]
fn stolen_nav_publisher_key_band_edge_cannot_lift_caution() {
    band_edge(PAR + 104 * BP, State::Caution);
}

#[test]
fn stolen_nav_publisher_key_band_edge_cannot_lift_halt() {
    band_edge(PAR + 504 * BP, State::Halt);
}

fn widen_for_persistent_gap() -> Fixture {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    c.finalize_setup();
    f.price(PAR + 150 * BP);
    assert_eq!(c.refresh(a).reasons, NAV_DEVIATION);
    let mut wide = f.cfg.clone();
    wide.thresholds.nav_dev_caution_bps = 200;
    c.set_asset(a, &wide);
    f.env.ledger().set_timestamp(NOW + 600);
    c.execute(&Action::Configure(a.clone()));
    assert_eq!(c.refresh(a).reasons, SOURCE_CHANGE | FALLBACK_PRICE);
    f
}

#[test]
fn persistent_gap_admitted_after_full_window() {
    let f = widen_for_persistent_gap();
    let c = f.client();
    let a = &f.asset;
    for i in 1..=2 * WINDOW / 300 {
        let t = NOW + 600 + i * 300;
        f.env.ledger().set_timestamp(t);
        f.price(PAR + 150 * BP);
        if i * 300 % DAY == 0 {
            c.publish_nav(a, &f.publisher(), &PAR, &t);
            c.post_snapshot(a, &f.attester(), &snapshot(t));
        }
        let r = c.refresh(a);
        if i * 300 < WINDOW {
            assert_eq!((r.state, r.price), (State::Caution, PAR));
            assert_ne!(r.reasons & SOURCE_CHANGE, 0);
        } else {
            assert_eq!((r.state, r.price), (State::Normal, PAR + 150 * BP));
        }
    }
    f.env.ledger().set_timestamp(NOW + 3 * DAY + 1);
    assert_eq!(c.refresh(a).state, State::Normal);
}

#[test]
fn persistent_gap_revert_clears_quarantine() {
    let f = widen_for_persistent_gap();
    let c = f.client();
    let a = &f.asset;
    f.env.ledger().set_timestamp(NOW + 3 * DAY + 1);
    assert_eq!(c.refresh(a).state, State::Halt);
    c.set_asset(a, &f.cfg);
    f.env.ledger().set_timestamp(NOW + 3 * DAY + 601);
    c.execute(&Action::Configure(a.clone()));
    assert_eq!(c.status(a).reasons & SOURCE_CHANGE, 0);
    let r = c.refresh(a);
    assert_eq!((r.state, r.reasons), (State::Caution, NAV_DEVIATION));
    assert_eq!(r.price, PAR + 100 * BP);
}

#[test]
fn partial_revert_does_not_release_a_looser_band_or_swapped_feed() {
    let f = widen_for_persistent_gap();
    let c = f.client();
    let a = &f.asset;
    let mut cfg = f.cfg.clone();
    cfg.thresholds.nav_dev_caution_bps = 175;
    c.set_asset(a, &cfg);
    f.env.ledger().set_timestamp(NOW + 1200);
    c.execute(&Action::Configure(a.clone()));
    assert_ne!(c.refresh(a).reasons & SOURCE_CHANGE, 0);

    cfg.sources = vec![&f.env, sep(&f.oracle, symbol_short!("OTHER"), DAY)];
    f.feed(symbol_short!("OTHER"), PAR, NOW + 1200);
    c.set_asset(a, &cfg);
    f.env.ledger().set_timestamp(NOW + 1800);
    c.execute(&Action::Configure(a.clone()));
    cfg.thresholds = f.cfg.thresholds.clone();
    c.set_asset(a, &cfg);
    f.env.ledger().set_timestamp(NOW + 2400);
    c.execute(&Action::Configure(a.clone()));
    assert_ne!(c.refresh(a).reasons & SOURCE_CHANGE, 0);
}

#[test]
fn stolen_admin_key_sequential_loosen_and_swap_require_two_windows() {
    let f = Fixture::ready();
    let c = f.client();
    let a = &f.asset;
    c.finalize_setup();
    let mut cfg = f.cfg.clone();
    cfg.thresholds.nav_dev_caution_bps = 100_000;
    cfg.thresholds.nav_dev_halt_bps = 100_000;
    for expected in [PAR, 5 * PAR] {
        if expected == 5 * PAR {
            cfg.sources = vec![&f.env, sep(&f.oracle, symbol_short!("FAKE"), 10 * DAY)];
            f.feed(symbol_short!("FAKE"), expected, f.env.ledger().timestamp());
        }
        let start = f.env.ledger().timestamp() + 600;
        c.set_asset(a, &cfg);
        f.env.ledger().set_timestamp(start);
        c.execute(&Action::Configure(a.clone()));
        for i in 0..WINDOW / 300 {
            f.env.ledger().set_timestamp(start + i * 300);
            let r = c.refresh(a);
            assert_eq!((r.state, r.price), (State::Caution, PAR));
            assert_ne!(r.reasons & SOURCE_CHANGE, 0);
        }
        f.env.ledger().set_timestamp(start + WINDOW);
        let r = c.refresh(a);
        assert_eq!((r.state, r.price), (State::Normal, expected));
    }
}

#[test]
fn band_edge_high_vote_limits_fx_discount() {
    let mut f = Fixture::new();
    f.cfg.nav.as_mut().unwrap().quote = Quote::Fx;
    f.cfg.fx = vec![&f.env, sep(&f.oracle, symbol_short!("FX"), DAY)];
    f.feed(symbol_short!("FX"), 2 * SCALE, NOW);
    f.price(2 * PAR);
    let other = Address::generate(&f.env);
    let nav = f.cfg.nav.as_mut().unwrap();
    nav.publishers.push_back(other.clone());
    nav.nav_quorum = 2;
    f.configure();
    f.client()
        .post_snapshot(&f.asset, &f.attester(), &snapshot(NOW));
    let c = f.client();
    let a = &f.asset;
    f.price(2 * (PAR - 104 * BP));
    c.publish_nav(a, &other, &(PAR - 9 * BP), &NOW);
    c.publish_nav(a, &f.publisher(), &PAR, &NOW);
    let r = f.check(State::Caution, NAV_DEVIATION);
    assert_eq!(r.nav_usd, Some(2 * PAR - 9 * BP));
    assert_eq!(r.price, 2 * (PAR - 100 * BP));
    f.price(2 * (PAR - 504 * BP));
    assert_eq!(c.refresh(a).state, State::Halt);
    assert_eq!(c.lastprice(a), None);
}

#[test]
fn band_edge_disjoint_caution_bands_halt() {
    let mut f = Fixture::new();
    f.cfg.thresholds.nav_dev_caution_bps = 4;
    let other = quorum_two(&mut f);
    f.env.ledger().set_timestamp(NOW + 1);
    f.price(PAR + 5 * BP);
    let c = f.client();
    c.publish_nav(&f.asset, &other, &(PAR + 10 * BP), &(NOW + 1));
    c.publish_nav(&f.asset, &f.publisher(), &PAR, &(NOW + 1));
    assert_eq!(c.status(&f.asset).state, State::Halt);
    assert_eq!(c.lastprice(&f.asset), None);
}
