use super::*;
use guard::{Guard, GuardClient, SCALE};
use mocks::{MockOracle, MockOracleClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Events, Ledger},
    token::StellarAssetClient,
    vec, Vec,
};

const NOW: u64 = 30_000;
const CLOSE: u64 = NOW + 100;
const EXPIRY: u64 = NOW + 333;
const BUCKET_END: u64 = EXPIRY - EXPIRY % 300 + 300;
const DEADLINE: u64 = EXPIRY + 600;
const PAR: i128 = 100 * SCALE;
const BP: i128 = PAR / 10_000;

struct Fixture {
    env: Env,
    market: Address,
    guard: Address,
    feed: Address,
    token: Address,
    admin: Address,
    creator: Address,
    alice: Address,
    bob: Address,
}

fn asset() -> guard::Asset {
    guard::Asset::Other(symbol_short!("RWA"))
}

impl Fixture {
    fn new() -> Self {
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
            market: env.register(PredictionMarket, (&admin,)),
            guard: env.register(Guard, (&admin, &Address::generate(&env), &600u64)),
            feed: env.register(MockOracle, ()),
            token,
            admin: admin.clone(),
            creator: Address::generate(&env),
            alice: Address::generate(&env),
            bob: Address::generate(&env),
            env,
        };
        let e = &f.env;
        let sac = StellarAssetClient::new(e, &f.token);
        sac.mint(&f.alice, &100);
        sac.mint(&f.bob, &100);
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
                challenge_contract: Some(f.creator.clone()),
            },
        );
        g.finalize_setup();
        f.publish_par(NOW);
        f
    }

    fn publish_par(&self, ts: u64) {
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

    fn client(&self) -> PredictionMarketClient<'_> {
        PredictionMarketClient::new(&self.env, &self.market)
    }

    fn guard(&self) -> GuardClient<'_> {
        GuardClient::new(&self.env, &self.guard)
    }

    fn balance(&self, who: &Address) -> i128 {
        token::Client::new(&self.env, &self.token).balance(who)
    }

    fn quote(&self, price: i128, timestamp: u64) {
        MockOracleClient::new(&self.env, &self.feed).set_sep(
            &mocks::Asset::Other(symbol_short!("RWA")),
            &mocks::PriceData { price, timestamp },
            &14,
        );
    }

    fn refresh(&self, ts: u64, price: i128) -> guard::State {
        self.env.ledger().set_timestamp(ts);
        self.quote(price, ts);
        self.guard().refresh(&asset()).state
    }

    fn spec(&self, oracle_kind: OracleKind, condition: Condition) -> MarketSpec {
        MarketSpec {
            oracle: match oracle_kind {
                OracleKind::Guard => self.guard.clone(),
                OracleKind::Sep40Only => self.feed.clone(),
            },
            oracle_kind,
            asset: Asset::Other(symbol_short!("RWA")),
            condition,
            collateral: self.token.clone(),
            close_ts: CLOSE,
            expiry_ts: EXPIRY,
            settle_window_secs: 600,
            max_defer_secs: DEADLINE - EXPIRY,
            question: String::from_str(&self.env, "RWA price at expiry?"),
        }
    }

    fn create(&self, kind: OracleKind, condition: Condition) -> u64 {
        self.client()
            .create_market(&self.creator, &self.spec(kind, condition))
    }

    fn bets(&self, id: u64) {
        let c = self.client();
        c.bet(&self.alice, &id, &Side::Yes, &10);
        c.bet(&self.bob, &id, &Side::No, &30);
    }
}

#[test]
fn naive_market_pays_manipulator_guarded_market_defers() {
    let f = Fixture::new();
    let c = f.client();
    let condition = Condition::PriceAbove(PAR + 100 * BP);
    let naive = f.create(OracleKind::Sep40Only, condition);
    let guarded = f.create(OracleKind::Guard, condition);
    f.bets(naive);
    f.bets(guarded);
    let manipulated = PAR + 200 * BP;
    assert_eq!(f.refresh(EXPIRY, manipulated), guard::State::Caution);
    assert_eq!(c.settle(&naive), Status::Settled(Side::Yes, manipulated));
    assert_eq!(c.claim(&f.alice, &naive), 40);
    assert_eq!(f.balance(&f.alice), 120);
    f.env.ledger().set_timestamp(BUCKET_END);
    assert_eq!(
        c.settle(&guarded),
        Status::Deferred(Reason::Guard(guard::NAV_DEVIATION))
    );
    assert!(c.try_claim(&f.alice, &guarded).is_err());
    assert_eq!(f.balance(&f.market), 40);
}

impl Fixture {
    fn event(&self, event: impl soroban_sdk::events::Event) {
        assert_eq!(
            self.env
                .events()
                .all()
                .filter_by_contract(&self.market)
                .events(),
            &[event.to_xdr(&self.env, &self.market)]
        );
    }
}

#[test]
fn guarded_yes_and_no_use_expiry_price_and_isolate_pools() {
    let f = Fixture::new();
    let c = f.client();
    let yes = f.create(OracleKind::Guard, Condition::PriceBelow(PAR + 1));
    let no = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    f.bets(yes);
    f.bets(no);
    c.bet(&f.bob, &no, &Side::No, &5);
    assert_eq!(c.pools(&yes), Stakes { yes: 10, no: 30 });
    assert_eq!(c.pools(&no), Stakes { yes: 10, no: 35 });
    assert_eq!(c.position(&no, &f.bob).stakes.no, 35);
    f.refresh(EXPIRY, PAR);
    f.refresh(EXPIRY + 300, PAR + BP);
    assert_eq!(c.settle(&yes), Status::Settled(Side::Yes, PAR));
    f.event(events::Settled {
        id: yes,
        outcome: Side::Yes,
        price: PAR,
    });
    assert_eq!(c.settle(&no), Status::Settled(Side::No, PAR));
    assert_eq!(c.try_claim(&f.bob, &yes), Err(Ok(Error::NoPayout.into())));
    assert_eq!(c.claim(&f.alice, &yes), 40);
    assert_eq!(c.claim(&f.bob, &no), 45);
    assert!(c.position(&no, &f.bob).claimed);
    assert_eq!(
        c.try_claim(&f.bob, &no),
        Err(Ok(Error::AlreadyClaimed.into()))
    );
    assert_eq!(c.try_settle(&yes), Err(Ok(Error::Finalized.into())));
    assert_eq!(
        (f.balance(&f.alice), f.balance(&f.bob), f.balance(&f.market)),
        (120, 80, 0)
    );
}

#[test]
fn open_bucket_cannot_settle() {
    let f = Fixture::new();
    let c = f.client();
    let start = EXPIRY - EXPIRY % 300;
    let early = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    let late = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    for id in [early, late] {
        f.bets(id);
    }
    assert_eq!(f.refresh(EXPIRY, PAR + 50 * BP), guard::State::Normal);
    assert_eq!(c.settle(&early), Status::Deferred(Reason::MissingPrice));
    assert_eq!(
        f.refresh(start + 200, PAR + 200 * BP),
        guard::State::Caution
    );
    assert_eq!(f.refresh(start + 300, PAR - BP), guard::State::Normal);
    f.env.ledger().set_timestamp(start + 599);
    assert_eq!(
        c.settle(&early),
        Status::Deferred(Reason::Guard(guard::NAV_DEVIATION))
    );
    f.env.ledger().set_timestamp(start + 600);
    for id in [early, late] {
        assert_eq!(c.settle(&id), Status::Settled(Side::No, PAR - BP));
        assert_eq!(c.claim(&f.bob, &id), 40);
    }
}

#[test]
fn caution_then_normal_in_expiry_bucket() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    assert_eq!(f.refresh(EXPIRY, PAR + 101 * BP), guard::State::Caution);
    let reason = Reason::MissingPrice;
    assert_eq!(c.settle(&id), Status::Deferred(reason));
    f.event(events::Deferred { id, reason });
    assert_eq!(c.market(&id).status, Status::Deferred(reason));
    assert_eq!(f.refresh(EXPIRY + 1, PAR - BP), guard::State::Normal);
    f.env.ledger().set_timestamp(BUCKET_END);
    assert_eq!(c.settle(&id), Status::Settled(Side::No, PAR - BP));
}

#[test]
fn halt_until_deadline_voids_and_refunds_both_sides() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    f.bets(id);
    c.bet(&f.bob, &id, &Side::Yes, &5);
    assert_eq!(f.refresh(EXPIRY, 2 * PAR), guard::State::Halt);
    let reason = Reason::Guard(f.guard().status(&asset()).reasons);
    f.env.ledger().set_timestamp(BUCKET_END);
    assert_eq!(c.settle(&id), Status::Deferred(reason));
    f.env.ledger().set_timestamp(DEADLINE - 1);
    assert_eq!(c.settle(&id), Status::Deferred(reason));
    assert_eq!(c.try_claim(&f.bob, &id), Err(Ok(Error::NotFinal.into())));
    f.env.ledger().set_timestamp(DEADLINE);
    assert_eq!(c.settle(&id), Status::Void);
    f.event(events::Voided { id });
    assert_eq!(c.try_settle(&id), Err(Ok(Error::Finalized.into())));
    assert_eq!(c.claim(&f.alice, &id), 10);
    assert_eq!(c.claim(&f.bob, &id), 35);
    assert_eq!(
        (f.balance(&f.alice), f.balance(&f.bob), f.balance(&f.market)),
        (100, 100, 0)
    );
}

#[test]
fn missing_expiry_uses_first_normal_even_if_latest_is_halted() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    assert_eq!(f.refresh(EXPIRY + 300, PAR + BP), guard::State::Normal);
    assert_eq!(f.refresh(NOW + 900, 2 * PAR), guard::State::Halt);
    assert_eq!(c.settle(&id), Status::Settled(Side::Yes, PAR + BP));
}

#[test]
fn normal_at_window_end_is_excluded_and_refunded_at_deadline() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    spec.expiry_ts = NOW + 300;
    spec.settle_window_secs = 300;
    let id = c.create_market(&f.creator, &spec);
    f.bets(id);
    assert_eq!(f.refresh(NOW + 600, PAR + BP), guard::State::Normal);
    assert_eq!(c.settle(&id), Status::Deferred(Reason::MissingPrice));
    f.env.ledger().set_timestamp(NOW + 900);
    assert_eq!(c.settle(&id), Status::Void);
    assert_eq!(c.claim(&f.alice, &id), 10);
    assert_eq!(c.claim(&f.bob, &id), 30);
}

#[test]
fn partial_interval_does_not_add_a_bucket_read() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    spec.settle_window_secs = 301;
    let id = c.create_market(&f.creator, &spec);
    f.refresh(EXPIRY + 300, 2 * PAR);
    assert_eq!(c.settle(&id), Status::Deferred(Reason::MissingPrice));
}

#[test]
fn normal_replaced_by_caution_in_same_bucket_cannot_settle() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR + 50 * BP));
    assert_eq!(f.refresh(EXPIRY, PAR), guard::State::Normal);
    assert_eq!(f.refresh(30_400, PAR + 200 * BP), guard::State::Caution);
    f.env.ledger().set_timestamp(BUCKET_END);
    assert_eq!(
        c.settle(&id),
        Status::Deferred(Reason::Guard(guard::NAV_DEVIATION))
    );
    assert_eq!(f.refresh(30_600, PAR + 80 * BP), guard::State::Normal);
    f.env.ledger().set_timestamp(BUCKET_END + 300);
    assert_eq!(c.settle(&id), Status::Settled(Side::Yes, PAR + 80 * BP));
}

#[test]
fn single_bucket_ending_at_deadline_pays_winner() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    spec.expiry_ts = BUCKET_END;
    spec.settle_window_secs = 300;
    spec.max_defer_secs = 300;
    let id = c.create_market(&f.creator, &spec);
    f.bets(id);
    let price = PAR + 50 * BP;
    assert_eq!(f.refresh(spec.expiry_ts, price), guard::State::Normal);
    for offset in [0, 1, 150, 299] {
        f.env.ledger().set_timestamp(spec.expiry_ts + offset);
        assert_eq!(c.settle(&id), Status::Deferred(Reason::MissingPrice));
    }
    f.env.ledger().set_timestamp(spec.expiry_ts + 300);
    assert_eq!(c.settle(&id), Status::Settled(Side::Yes, price));
    assert_eq!(c.claim(&f.alice, &id), 40);
}

#[test]
fn last_of_three_buckets_ending_at_deadline_can_settle() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    spec.expiry_ts = BUCKET_END;
    spec.settle_window_secs = 900;
    spec.max_defer_secs = 900;
    let id = c.create_market(&f.creator, &spec);
    for offset in [0, 300] {
        assert_eq!(
            f.refresh(spec.expiry_ts + offset, PAR + 200 * BP),
            guard::State::Caution
        );
    }
    let price = PAR + 50 * BP;
    assert_eq!(f.refresh(spec.expiry_ts + 600, price), guard::State::Normal);
    for offset in [600, 899] {
        f.env.ledger().set_timestamp(spec.expiry_ts + offset);
        assert_eq!(
            c.settle(&id),
            Status::Deferred(Reason::Guard(guard::NAV_DEVIATION))
        );
    }
    f.env.ledger().set_timestamp(spec.expiry_ts + 900);
    assert_eq!(c.settle(&id), Status::Settled(Side::Yes, price));
}

#[test]
fn first_normal_is_independent_of_settle_time_until_cutoff() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    spec.settle_window_secs = 900;
    spec.max_defer_secs = 900;
    let ids: [u64; 64] = core::array::from_fn(|_| c.create_market(&f.creator, &spec));
    let start = EXPIRY - EXPIRY % 300;
    let first = PAR + 40 * BP;
    assert_eq!(f.refresh(EXPIRY, PAR + 200 * BP), guard::State::Caution);
    assert_eq!(c.settle(&ids[0]), Status::Deferred(Reason::MissingPrice));
    assert_eq!(f.refresh(start + 300, first), guard::State::Normal);
    assert_eq!(
        c.settle(&ids[0]),
        Status::Deferred(Reason::Guard(guard::NAV_DEVIATION))
    );
    assert_eq!(f.refresh(start + 600, PAR - BP), guard::State::Normal);
    let times = [start + 600, start + 900, EXPIRY + spec.max_defer_secs]
        .into_iter()
        .chain((4..63).map(|i| start + i * 300))
        .chain([start + 63 * 300 - 1]);
    for (id, ts) in ids.iter().zip(times) {
        f.env.ledger().set_timestamp(ts);
        assert_eq!(c.settle(id), Status::Settled(Side::Yes, first), "t={ts}");
    }
    f.env.ledger().set_timestamp(start + 63 * 300);
    assert_eq!(c.settle(&ids[63]), Status::Void);
}

#[test]
fn late_settle_cannot_change_outcome() {
    let f = Fixture::new();
    let c = f.client();
    let start = EXPIRY - EXPIRY % 300;
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR + 50 * BP));
    spec.settle_window_secs = 900;
    spec.max_defer_secs = 900;
    let [early, late, empty] = core::array::from_fn(|_| {
        let id = c.create_market(&f.creator, &spec);
        f.bets(id);
        // Simulate a stored market created before the Guard deferral limit.
        let mut market = c.market(&id);
        market.spec.max_defer_secs = 7 * 86_400;
        f.env.as_contract(&f.market, || {
            f.env.storage().persistent().set(&Key::Market(id), &market);
        });
        id
    });
    assert_eq!(f.refresh(start, PAR), guard::State::Normal);
    assert_eq!(
        f.refresh(start + 300, PAR + 200 * BP),
        guard::State::Caution
    );
    assert_eq!(f.refresh(start + 600, PAR + 80 * BP), guard::State::Normal);
    assert_eq!(c.settle(&early), Status::Settled(Side::No, PAR));
    assert_eq!(c.claim(&f.bob, &early), 40);
    for i in 3..=66 {
        f.publish_par(start + i * 300);
        if i == 64 {
            assert!(f.guard().round_at(&asset(), &start).is_none());
            let retained = f.guard().round_at(&asset(), &(start + 600)).unwrap();
            assert_eq!(retained.state, guard::State::Normal);
            assert_eq!(retained.price, PAR + 80 * BP);
            assert_eq!(c.settle(&late), Status::Void);
        }
    }
    assert!(f.guard().round_at(&asset(), &(start + 600)).is_none());
    assert_eq!(c.settle(&empty), Status::Void);
    for id in [late, empty] {
        assert_eq!(c.claim(&f.alice, &id), 10);
        assert_eq!(c.claim(&f.bob, &id), 30);
    }
    assert_eq!(f.balance(&f.market), 0);
}

#[test]
fn guard_defer_limit_and_cutoff_use_expiry_bucket() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    for defer in [63 * 300, 7 * 86_400] {
        spec.max_defer_secs = defer;
        assert_eq!(
            c.try_create_market(&f.creator, &spec),
            Err(Ok(Error::InvalidSpec.into()))
        );
    }
    spec.max_defer_secs = 63 * 300 - 1;
    let before = c.create_market(&f.creator, &spec);
    let at = c.create_market(&f.creator, &spec);
    f.refresh(EXPIRY, PAR);
    let cutoff = EXPIRY - EXPIRY % 300 + 63 * 300;
    f.env.ledger().set_timestamp(cutoff - 1);
    assert_eq!(c.settle(&before), Status::Settled(Side::No, PAR));
    f.env.ledger().set_timestamp(cutoff);
    assert_eq!(c.settle(&at), Status::Void);
}

#[contract]
struct ExpensiveOracle;

#[contractimpl]
impl ExpensiveOracle {
    pub fn resolution() -> u32 {
        300
    }

    pub fn round_at(env: Env, _asset: Asset, _timestamp: u64) {
        // Exceed the host memory budget if settlement ever calls this oracle.
        for _ in 0..1024 {
            soroban_sdk::Bytes::from_slice(&env, &[0; 65_536]);
        }
    }
}

#[test]
fn failed_window_read_defers_until_history_cutoff() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    spec.oracle = f.feed.clone(); // Has resolution but no round_at.
    let id = c.create_market(&f.creator, &spec);
    f.env.ledger().set_timestamp(DEADLINE);
    assert_eq!(c.settle(&id), Status::Deferred(Reason::MissingStatus));
    f.env
        .ledger()
        .set_timestamp(EXPIRY - EXPIRY % 300 + 63 * 300);
    assert_eq!(c.settle(&id), Status::Void);
}

#[test]
fn guard_history_cutoff_refunds_without_calling_oracle() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    spec.oracle = f.env.register(ExpensiveOracle, ());
    let at = c.create_market(&f.creator, &spec);
    let after = c.create_market(&f.creator, &spec);
    f.bets(at);
    f.bets(after);
    let cutoff = EXPIRY - EXPIRY % 300 + 63 * 300;
    for (id, ts) in [(at, cutoff), (after, cutoff + 30 * 86_400)] {
        f.env.ledger().set_timestamp(ts);
        assert_eq!(c.settle(&id), Status::Void);
        assert_eq!(c.claim(&f.alice, &id), 10);
        assert_eq!(c.claim(&f.bob, &id), 30);
    }
}

#[test]
fn guard_window_requires_one_resolution() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    for window in [0, 299] {
        spec.settle_window_secs = window;
        assert_eq!(
            c.try_create_market(&f.creator, &spec),
            Err(Ok(Error::InvalidSpec.into()))
        );
    }
    spec.settle_window_secs = 300;
    c.create_market(&f.creator, &spec);
}

#[test]
fn settlement_window_is_bounded_by_defer_and_32_buckets() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    spec.settle_window_secs = spec.max_defer_secs + 1;
    assert_eq!(
        c.try_create_market(&f.creator, &spec),
        Err(Ok(Error::InvalidSpec.into()))
    );
    spec.max_defer_secs = 33 * 300;
    spec.settle_window_secs = 32 * 300 + 1;
    assert_eq!(
        c.try_create_market(&f.creator, &spec),
        Err(Ok(Error::InvalidSpec.into()))
    );
    spec.settle_window_secs = 32 * 300;
    // Fill the history before expiry so the full scan still runs before the deadline.
    spec.expiry_ts += 31 * 300;
    let id = c.create_market(&f.creator, &spec);
    let last = spec.expiry_ts + 31 * 300;
    for ts in (EXPIRY..last).step_by(300) {
        f.refresh(ts, 2 * PAR);
    }
    f.publish_par(last);
    f.refresh(last + 300, 2 * PAR);
    // Debug snapshots of 64 slots per call exhaust the host's shadow budget.
    // Keep the invocation limits and turn off diagnostics for this scan.
    f.env
        .host()
        .set_diagnostic_level(Default::default())
        .unwrap();
    assert_eq!(c.settle(&id), Status::Settled(Side::No, PAR));
}

#[test]
#[should_panic(expected = "symbol not found in slice of strs")]
fn rejects_nav_deviation_condition_on_the_wire() {
    use soroban_sdk::{IntoVal, TryFromVal, Val};
    let env = Env::default();
    let encoded: Val = (Symbol::new(&env, "NavDeviationAbove"), 200u32).into_val(&env);
    let _ = Condition::try_from_val(&env, &encoded);
}

#[test]
fn caution_round_at_expiry_never_settles_even_after_normal() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR + 50 * BP));
    f.bets(id);
    assert_eq!(f.refresh(EXPIRY, PAR + 200 * BP), guard::State::Caution);
    f.env.ledger().set_timestamp(BUCKET_END);
    assert_eq!(
        c.settle(&id),
        Status::Deferred(Reason::Guard(guard::NAV_DEVIATION))
    );
    assert_eq!(f.refresh(EXPIRY + 300, PAR), guard::State::Normal);
    assert_eq!(
        f.guard().price(&asset(), &EXPIRY).unwrap().price,
        PAR + 100 * BP
    );
    f.env.ledger().set_timestamp(BUCKET_END + 300);
    assert_eq!(c.settle(&id), Status::Settled(Side::No, PAR));
    assert_eq!(c.try_claim(&f.alice, &id), Err(Ok(Error::NoPayout.into())));
    assert_eq!(c.claim(&f.bob, &id), 40);
}

#[test]
fn challenged_round_stays_ineligible_after_clear() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR + 50 * BP));
    f.refresh(EXPIRY, PAR + 80 * BP);
    f.guard().set_challenge_flag(&asset(), &true);
    f.env.ledger().set_timestamp(BUCKET_END);
    assert_eq!(
        c.settle(&id),
        Status::Deferred(Reason::Guard(guard::CHALLENGED))
    );
    f.refresh(EXPIRY + 300, PAR);
    f.guard().set_challenge_flag(&asset(), &false);
    f.guard().refresh(&asset());
    f.env.ledger().set_timestamp(BUCKET_END + 300);
    assert_eq!(c.settle(&id), Status::Settled(Side::No, PAR));
}

#[test]
fn raw_fallback_within_one_resolution_only() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Sep40Only, Condition::PriceBelow(PAR));
    f.env.ledger().set_timestamp(EXPIRY);
    f.quote(PAR, EXPIRY - 301);
    assert_eq!(c.settle(&id), Status::Deferred(Reason::MissingPrice));
    f.quote(PAR - BP, EXPIRY - 300);
    assert_eq!(c.settle(&id), Status::Settled(Side::Yes, PAR - BP));
}

#[test]
fn empty_winning_side_refunds_everyone() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    c.bet(&f.alice, &id, &Side::Yes, &20);
    c.bet(&f.bob, &id, &Side::Yes, &10);
    f.refresh(EXPIRY, PAR);
    f.env.ledger().set_timestamp(BUCKET_END);
    assert_eq!(c.settle(&id), Status::Settled(Side::No, PAR));
    assert_eq!(c.claim(&f.alice, &id), 20);
    assert_eq!(c.claim(&f.bob, &id), 10);
    assert_eq!(f.balance(&f.market), 0);
}

#[test]
fn pro_rata_dust_is_less_than_winner_count() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    c.bet(&f.alice, &id, &Side::Yes, &1);
    c.bet(&f.bob, &id, &Side::Yes, &2);
    c.bet(&f.bob, &id, &Side::No, &5);
    f.refresh(EXPIRY, PAR + BP);
    f.env.ledger().set_timestamp(BUCKET_END);
    c.settle(&id);
    assert_eq!(c.claim(&f.bob, &id), 5);
    assert_eq!(c.claim(&f.alice, &id), 2);
    let dust = f.balance(&f.market);
    assert_eq!(dust, 1);
    assert!(dust < 2);
}

#[test]
fn rejects_invalid_specs() {
    let f = Fixture::new();
    let c = f.client();
    let spec = f.spec(OracleKind::Sep40Only, Condition::PriceAbove(PAR));
    let account = Address::from_str(
        &f.env,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    );
    let reject = |s: MarketSpec| {
        assert_eq!(
            c.try_create_market(&f.creator, &s),
            Err(Ok(Error::InvalidSpec.into()))
        )
    };
    reject(MarketSpec {
        close_ts: NOW,
        ..spec.clone()
    });
    reject(MarketSpec {
        expiry_ts: CLOSE - 1,
        ..spec.clone()
    });
    reject(MarketSpec {
        max_defer_secs: u64::MAX,
        ..spec.clone()
    });
    reject(MarketSpec {
        oracle: account.clone(),
        ..spec.clone()
    });
    reject(MarketSpec {
        collateral: account.clone(),
        ..spec.clone()
    });
    reject(MarketSpec {
        expiry_ts: u64::MAX,
        ..spec.clone()
    });
    reject(MarketSpec {
        oracle: f.token.clone(),
        ..spec.clone()
    });
    reject(MarketSpec {
        asset: Asset::Stellar(account),
        ..spec
    });
}

#[test]
fn close_must_precede_expiry_bucket() {
    let f = Fixture::new();
    let c = f.client();
    for kind in [OracleKind::Guard, OracleKind::Sep40Only] {
        let mut spec = f.spec(kind, Condition::PriceAbove(PAR));
        for close in [EXPIRY, NOW + 300, EXPIRY - 1] {
            spec.close_ts = close;
            assert_eq!(
                c.try_create_market(&f.creator, &spec),
                Err(Ok(Error::InvalidSpec.into()))
            );
        }
        spec.close_ts = NOW + 299;
        c.create_market(&f.creator, &spec);
    }
}

#[test]
fn sep40_defer_limit_is_seven_days() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Sep40Only, Condition::PriceAbove(PAR));
    spec.max_defer_secs = 7 * 86_400;
    c.create_market(&f.creator, &spec);
    spec.max_defer_secs += 1;
    assert_eq!(
        c.try_create_market(&f.creator, &spec),
        Err(Ok(Error::InvalidSpec.into()))
    );
}

#[test]
fn market_pool_and_position_ttls_follow_writes_settle_and_claim() {
    use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
    let f = Fixture::new();
    let c = f.client();
    let target = 60 * 17_280;
    let check = |keys: &[Key]| {
        f.env.as_contract(&f.market, || {
            assert_eq!(f.env.storage().instance().get_ttl(), target);
            for key in keys {
                assert_eq!(f.env.storage().persistent().get_ttl(key), target);
            }
        });
    };
    check(&[]);
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    check(&[Key::Market(id)]);
    f.bets(id);
    check(&[Key::Market(id), Key::Position(id, f.alice.clone())]);
    let other = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    f.bets(other);
    f.refresh(EXPIRY, PAR + BP);
    f.env.ledger().set_timestamp(BUCKET_END);
    c.settle(&id);
    f.env.ledger().set_sequence_number(target / 2 + 1);
    c.settle(&other);
    check(&[Key::Market(other)]);
    c.claim(&f.alice, &id);
    check(&[Key::Market(id), Key::Position(id, f.alice.clone())]);
}

#[test]
fn failed_bets_and_time_boundaries_leave_escrow_unchanged() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    for amount in [-1, 0, 101] {
        assert!(c.try_bet(&f.alice, &id, &Side::Yes, &amount).is_err());
    }
    for ts in [CLOSE, EXPIRY - 1] {
        f.env.ledger().set_timestamp(ts);
        assert_eq!(
            c.try_bet(&f.alice, &id, &Side::Yes, &1),
            Err(Ok(Error::Closed.into()))
        );
        assert_eq!(c.try_settle(&id), Err(Ok(Error::TooEarly.into())));
    }
    assert_eq!(c.pools(&id), Stakes::default());
    assert_eq!(f.balance(&f.market), 0);
}

#[test]
fn writes_require_the_named_signer_and_settle_is_public() {
    let f = Fixture::new();
    let c = f.client();
    let spec = f.spec(OracleKind::Guard, Condition::PriceAbove(PAR));
    f.env.set_auths(&[]);
    assert!(c.try_create_market(&f.creator, &spec).is_err());
    f.env.mock_all_auths();
    let id = c.create_market(&f.creator, &spec);
    assert_eq!(f.env.auths()[0].0, f.creator);
    f.event(events::Created {
        id,
        creator: f.creator.clone(),
        spec,
    });
    f.env.set_auths(&[]);
    assert!(c.try_bet(&f.alice, &id, &Side::Yes, &10).is_err());
    f.env.mock_all_auths();
    c.bet(&f.alice, &id, &Side::Yes, &10);
    assert_eq!(f.env.auths()[0].0, f.alice);
    assert!(matches!(
        &f.env.auths()[0].1.function,
        soroban_sdk::testutils::AuthorizedFunction::Contract((address, name, _))
            if address == &f.market && name == &symbol_short!("bet")
    ));
    f.event(events::Bet {
        id,
        user: f.alice.clone(),
        side: Side::Yes,
        amount: 10,
    });
    f.refresh(EXPIRY, PAR + BP);
    f.env.set_auths(&[]);
    f.env.ledger().set_timestamp(BUCKET_END);
    assert_eq!(c.settle(&id), Status::Settled(Side::Yes, PAR + BP));
    assert!(c.try_claim(&f.alice, &id).is_err());
    f.env.mock_all_auths();
    assert_eq!(c.claim(&f.alice, &id), 10);
    assert_eq!(f.env.auths()[0].0, f.alice);
    f.event(events::Claimed {
        id,
        user: f.alice.clone(),
        amount: 10,
    });
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn constructor_requires_admin_auth() {
    let f = Fixture::new();
    let hash = f.env.upload(PredictionMarket);
    f.env.set_auths(&[]);
    f.env.as_contract(&f.feed, || {
        f.env
            .deployer()
            .with_current_contract([0; 32])
            .deploy_contract(soroban_sdk::ContractExecutable::Wasm(hash), (&f.creator,));
    });
}

#[test]
fn missing_round_defers_and_a_late_raw_price_cannot_revive_market() {
    let f = Fixture::new();
    let c = f.client();
    let fresh_guard = f
        .env
        .register(Guard, (&f.creator, &Address::generate(&f.env), &600u64));
    let id = c.create_market(
        &f.creator,
        &MarketSpec {
            oracle: fresh_guard,
            ..f.spec(OracleKind::Guard, Condition::PriceAbove(PAR))
        },
    );
    let raw = f.create(OracleKind::Sep40Only, Condition::PriceAbove(PAR));
    f.env.ledger().set_timestamp(EXPIRY);
    assert_eq!(c.settle(&id), Status::Deferred(Reason::MissingPrice));
    assert_eq!(c.settle(&raw), Status::Deferred(Reason::MissingPrice));
    f.quote(PAR + BP, EXPIRY);
    f.env.ledger().set_timestamp(DEADLINE + 1);
    assert_eq!(c.settle(&raw), Status::Void);
}

#[test]
fn payout_handles_products_larger_than_i128() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.create(OracleKind::Guard, Condition::PriceAbove(PAR));
    let stake = 1i128 << 80;
    let sac = StellarAssetClient::new(&f.env, &f.token);
    sac.mint(&f.alice, &stake);
    sac.mint(&f.bob, &stake);
    c.bet(&f.alice, &id, &Side::Yes, &stake);
    c.bet(&f.bob, &id, &Side::No, &stake);
    f.refresh(EXPIRY, PAR + BP);
    f.env.ledger().set_timestamp(BUCKET_END);
    c.settle(&id);
    assert_eq!(c.claim(&f.alice, &id), 2 * stake);
    assert_eq!(f.balance(&f.market), 0);
}
