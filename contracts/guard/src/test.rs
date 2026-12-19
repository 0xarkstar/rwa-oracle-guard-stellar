use super::*;
use mocks::{MockOracle, MockOracleClient};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Events, IssuerFlags, Ledger},
    token::StellarAssetClient,
    vec, BytesN, String, Symbol, I256, U256,
};

const DAY: u64 = 86_400;
const NOW: u64 = 4 * DAY + 9 * 3600; // Monday, 09:00 UTC
const PAR: i128 = 100 * SCALE;
const BP: i128 = PAR / 10_000;

struct Fixture {
    env: Env,
    guard: Address,
    admin: Address,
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
        let guard = env.register(Guard, (&admin,));
        let asset = Asset::Stellar(Address::generate(&env));
        let cfg = AssetConfig {
            sources: vec![&env, sep(&oracle, symbol_short!("RWA"), 10 * DAY)],
            fx: Vec::new(&env),
            token: None,
            watch_holders: Vec::new(&env),
            nav: NavConfig {
                publisher: Address::generate(&env),
                max_age_secs: 10 * DAY,
                quote: Quote::Usd,
                expected_daily_accrual_bps: 20,
                jump_tolerance_bps: 10,
            },
            thresholds: Thresholds {
                min_sources: 1,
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
            attester: Address::generate(&env),
            issuer: Address::generate(&env),
            challenge_contract: Some(Address::generate(&env)),
        };
        let f = Self {
            env,
            guard,
            admin,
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
        f.client().publish_nav(&f.asset, &PAR, &NOW);
        f.client().post_snapshot(&f.asset, &snapshot(NOW));
        f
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
    fn mixed(&mut self) {
        self.cfg.sources.push_back(Feed {
            source: Source::RedStone(RedStone {
                contract: self.oracle.clone(),
                feed_id: String::from_str(&self.env, "CETES"),
            }),
            max_age_secs: 60,
        });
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
    f.cfg.nav.max_age_secs = 60;
    f.configure();
    f.client().post_snapshot(&f.asset, &snapshot(NOW));
    assert_eq!(f.check(State::Halt, NAV_STALE).price, 0);
    assert_eq!(f.client().lastprice(&f.asset), None);
    f.client().publish_nav(&f.asset, &PAR, &NOW);
    f.env.ledger().set_timestamp(NOW + 60);
    f.check(State::Normal, 0);
    f.env.ledger().set_timestamp(NOW + 61);
    f.check(State::Caution, NAV_STALE);
}

#[test]
fn mxn_nav_uses_fresh_fx_median() {
    let mut f = Fixture::new();
    f.cfg.nav.quote = Quote::Fx;
    f.cfg.fx = vec![
        &f.env,
        sep(&f.oracle, symbol_short!("MXN"), 60),
        sep(&f.oracle, symbol_short!("MXN2"), 60),
    ];
    f.configure();
    f.client().publish_nav(&f.asset, &(2000 * SCALE), &NOW);
    f.client().post_snapshot(&f.asset, &snapshot(NOW));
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
            f.client()
                .publish_nav(&f.asset, &(PAR - allowance * BP - extra), &(NOW + elapsed));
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
    f.cfg.nav.quote = Quote::Fx;
    f.cfg.fx = vec![&f.env, sep(&f.oracle, symbol_short!("MXN"), 60)];
    f.feed(symbol_short!("MXN"), SCALE / 20, NOW);
    f.configure();
    assert_eq!(
        f.check(State::Caution, NAV_STALE | FALLBACK_PRICE).nav_usd,
        None
    );
    f.env.ledger().set_timestamp(NOW + 1);
    f.client()
        .publish_nav(&f.asset, &(2000 * SCALE), &(NOW + 1));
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
    f.client().publish_nav(&f.asset, &PAR, &NOW);
    f.check(State::Caution, SNAPSHOT_STALE);
    f.client().post_snapshot(&f.asset, &snapshot(NOW));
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
    f.client().post_snapshot(&f.asset, &s);
    f.check(State::Caution, THIN_MARKET);
    s.volume_24h_usd += 1;
    s.trades_24h -= 1;
    f.client().post_snapshot(&f.asset, &s);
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
    c.set_challenge_flag(&f.asset, &true);
    c.admin_halt(&f.asset, &true);
    f.check(
        State::Halt,
        REDEMPTIONS_PAUSED | CHALLENGED | ADMIN_HALT | FALLBACK_PRICE,
    );
    c.issuer_flag(&f.asset, &IssuerFlag::None);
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
    c.publish_nav(a, &PAR, &NOW);
    c.post_snapshot(a, &snapshot(NOW));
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
    c.publish_nav(&other, &PAR, &NOW);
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
    assert!(c.try_publish_nav(a, &PAR, &NOW).is_err());
    assert!(c.try_post_snapshot(a, &snapshot(NOW)).is_err());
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
    f.env.register(Guard, (&f.admin,));
    check(&f.admin, 1);
    c.set_asset(a, &f.cfg);
    check(&f.admin, 1);
    c.publish_nav(a, &PAR, &NOW);
    check(&f.cfg.nav.publisher, 2);
    c.post_snapshot(a, &snapshot(NOW));
    check(&f.cfg.attester, 2);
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
            c.try_publish_nav(&f.asset, &price, &ts),
            Err(Ok(Error::InvalidData.into()))
        );
    }
    for ts in [NOW - 1, NOW + 1] {
        assert_eq!(
            c.try_post_snapshot(&f.asset, &snapshot(ts)),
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
    check(State::Normal, Some(PAR));
    c.issuer_flag(a, &IssuerFlag::Frozen);
    check(State::Halt, None);
    c.issuer_flag(a, &IssuerFlag::None);
    check(State::Normal, Some(PAR));
    c.set_challenge_flag(a, &true);
    check(State::Caution, Some(PAR));
    c.set_challenge_flag(a, &false);
    check(State::Normal, Some(PAR));
    f.env.ledger().set_timestamp(NOW + 300);
    f.price(PAR + BP);
    let mut thin = snapshot(NOW + 300);
    thin.trades_24h = 0;
    c.post_snapshot(a, &thin);
    check(State::Caution, Some(PAR + BP));
    c.publish_nav(a, &(2 * PAR), &(NOW + 300));
    check(State::Halt, None);
}

#[test]
fn missing_nav_band_never_serves_unchecked_median() {
    let mut f = Fixture::new();
    f.cfg.nav.quote = Quote::Fx;
    f.cfg.fx = vec![&f.env, sep(&f.oracle, symbol_short!("MXN"), 60)];
    f.configure();
    let c = f.client();
    let a = &f.asset;
    f.price(10 * PAR);
    c.post_snapshot(a, &snapshot(NOW));
    c.refresh(a);
    f.check(State::Halt, NAV_STALE | FX_STALE);
    assert_eq!(c.lastprice(a), None);
    c.publish_nav(a, &(2000 * SCALE), &NOW);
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
    let id = f.env.register(Guard, (&f.admin,));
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
            .deploy_contract(soroban_sdk::ContractExecutable::Wasm(hash), (&f.admin,));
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
    c.publish_nav(a, &PAR, &NOW);
    c.post_snapshot(a, &snapshot(NOW));
    f.env.ledger().set_timestamp(NOW + 1);
    c.publish_nav(a, &PAR, &(NOW + 1));
    c.admin_halt(a, &false);
    c.issuer_flag(a, &IssuerFlag::None);
    c.set_challenge_flag(a, &false);
    let keys = [
        Key::Assets,
        Key::LastOpenNormal(a.clone()),
        Key::Halted(a.clone()),
        Key::Issuer(a.clone()),
        Key::Challenged(a.clone()),
        Key::Config(a.clone()),
        Key::Nav(a.clone()),
        Key::Previous(a.clone()),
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
