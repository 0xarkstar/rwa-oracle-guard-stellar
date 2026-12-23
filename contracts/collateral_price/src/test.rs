extern crate std;

mod attacks;
mod one_feed;
mod pool;
mod random;

use crate::{wire, Asset, CollateralPrice, CollateralPriceClient, Error};
use guard::{Guard, GuardClient, IssuerFlag, SCALE};
use mocks::{MockOracle, MockOracleClient};
use soroban_sdk::{
    symbol_short,
    testutils::{storage::Persistent, Address as _, EnvTestConfig, Ledger},
    vec, Address, Env, Vec,
};

const DAY: u64 = 86_400;
const START: u64 = 20_800 * DAY;
const WAIT: u64 = 7_200;
const WINDOW: u64 = 3_000;
const GAP: u64 = 900;
const DROP: u32 = 1_000;
const STEP: u64 = 300;
const VALUE: i128 = SCALE;
const CENT: i128 = SCALE / 100;

struct Fixture {
    env: Env,
    feeds: [Address; 2],
    guard: Address,
    oracle: Address,
    admin: Address,
    publishers: [Address; 2],
    token: Address,
    loan: Address,
}

fn guard_config(env: &Env, feeds: &[Address; 2], asset: &Address) -> guard::AssetConfig {
    let feed = |contract: &Address| guard::Feed {
        source: guard::Source::Sep40(guard::Sep40 {
            contract: contract.clone(),
            asset: guard::Asset::Stellar(asset.clone()),
        }),
        max_age_secs: 1_800,
    };
    guard::AssetConfig {
        sources: vec![env, feed(&feeds[0]), feed(&feeds[1])],
        fx: Vec::new(env),
        token: None,
        watch_holders: Vec::new(env),
        nav: None,
        // As on testnet.
        thresholds: guard::Thresholds {
            max_fallback_age_secs: 3_600,
            min_sources: 2,
            max_dispersion_bps: 50,
            nav_dev_caution_bps: 50,
            nav_dev_halt_bps: 300,
            snapshot_max_age_secs: 3_600,
            min_volume_24h_usd: 1,
            min_trades_24h: 1,
            closed_move_bps: 50,
        },
        schedule: guard::Schedule {
            always_open: true,
            weekday_mask: 0,
            open_minute: 0,
            close_minute: 0,
        },
        attesters: Vec::new(env),
        min_attesters: 0,
        issuer: feeds[0].clone(),
        challenge_contract: Some(feeds[1].clone()),
    }
}

impl Fixture {
    fn new() -> Self {
        Self::with(|_| {})
    }

    fn with(change: impl Fn(&mut guard::AssetConfig)) -> Self {
        Self::waiting(WAIT, change)
    }

    fn waiting(wait: u64, change: impl Fn(&mut guard::AssetConfig)) -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.cost_estimate().budget().reset_unlimited();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_timestamp(START);
        env.mock_all_auths_allowing_non_root_auth();
        let admin = Address::generate(&env);
        let token = || {
            env.register_stellar_asset_contract_v2(admin.clone())
                .address()
        };
        let (collateral, loan) = (token(), token());
        let feeds = [(); 2].map(|()| env.register(MockOracle, ()));
        let publishers = [(); 2].map(|()| Address::generate(&env));
        let guard = env.register(Guard, (&admin, &Address::generate(&env), &1u64));
        let client = GuardClient::new(&env, &guard);
        let mut cfg = guard_config(&env, &feeds, &collateral);
        cfg.nav = Some(guard::NavConfig {
            publishers: vec![&env, publishers[0].clone(), publishers[1].clone()],
            nav_quorum: 1,
            max_age_secs: 4 * DAY,
            quote: guard::Quote::Usd,
            expected_daily_accrual_bps: 1,
            jump_tolerance_bps: 20,
            nav_agree_bps: 10,
        });
        change(&mut cfg);
        client.set_asset(&guard::Asset::Stellar(collateral.clone()), &cfg);
        client.set_asset(
            &guard::Asset::Stellar(loan.clone()),
            &guard_config(&env, &feeds, &loan),
        );
        let oracle = env.register(
            CollateralPrice,
            (
                &guard,
                vec![&env, Asset::Stellar(collateral.clone())],
                wait,
                WINDOW,
                GAP,
                DROP,
            ),
        );
        let f = Self {
            env,
            feeds,
            guard,
            oracle,
            admin,
            publishers,
            token: collateral,
            loan,
        };
        for publisher in &f.publishers {
            f.guard().publish_nav(&f.asset(), publisher, &VALUE, &START);
        }
        f.at(0, VALUE);
        assert_eq!(f.price(), Some(VALUE));
        f
    }

    fn guard(&self) -> GuardClient<'_> {
        GuardClient::new(&self.env, &self.guard)
    }

    fn asset(&self) -> guard::Asset {
        guard::Asset::Stellar(self.token.clone())
    }

    fn client(&self) -> CollateralPriceClient<'_> {
        CollateralPriceClient::new(&self.env, &self.oracle)
    }

    fn set(&self, asset: &Address, prices: [i128; 2]) {
        for (feed, price) in self.feeds.iter().zip(prices) {
            MockOracleClient::new(&self.env, feed).set_sep(
                &mocks::Asset::Stellar(asset.clone()),
                &mocks::PriceData {
                    price,
                    timestamp: self.env.ledger().timestamp(),
                },
                &14,
            );
        }
    }

    fn publish(&self, value: i128) {
        let now = self.env.ledger().timestamp();
        self.guard()
            .publish_nav(&self.asset(), &self.publishers[0], &value, &now);
    }

    /// Moves the time and the market. Nobody looks at it yet.
    fn market(&self, elapsed: u64, prices: [i128; 2]) {
        self.env.ledger().set_timestamp(START + elapsed);
        self.set(&self.token, prices);
        self.set(&self.loan, [SCALE; 2]);
        self.guard()
            .refresh(&guard::Asset::Stellar(self.loan.clone()));
    }

    fn observe(&self) -> Option<crate::Low> {
        self.client().observe(&Asset::Stellar(self.token.clone()))
    }

    fn at(&self, elapsed: u64, price: i128) {
        self.market(elapsed, [price; 2]);
        self.observe();
    }

    /// Observes one price in every bucket, both ends included.
    fn hold(&self, from: u64, to: u64, price: i128) {
        for elapsed in (from..=to).step_by(STEP as usize) {
            self.at(elapsed, price);
        }
    }

    fn price(&self) -> Option<i128> {
        self.client()
            .lastprice(&Asset::Stellar(self.token.clone()))
            .map(|p| p.price)
    }

    fn since(&self) -> Option<u64> {
        self.client()
            .low(&Asset::Stellar(self.token.clone()))
            .filter(|low| low.since > 0)
            .map(|low| low.since - START)
    }
}

#[test]
fn the_guards_price_passes_unchanged() {
    let f = Fixture::new();
    // Normal, then Caution at the edge of the 0.5% band.
    for (market, served) in [
        (VALUE + VALUE / 1_000, VALUE + VALUE / 1_000),
        (102 * CENT, VALUE + VALUE / 200),
        (98 * CENT, VALUE - VALUE / 200),
    ] {
        f.at(STEP, market);
        assert_eq!(f.price(), Some(served));
        let ours = f.client().lastprice(&Asset::Stellar(f.token.clone()));
        let theirs = f.guard().lastprice(&f.asset());
        assert_eq!(
            ours.map(|p| (p.price, p.timestamp)),
            theirs.map(|p| (p.price, p.timestamp))
        );
    }
}

#[test]
fn a_false_high_market_gets_the_value_and_no_more() {
    let f = Fixture::new();
    for market in [104 * CENT, 10 * SCALE, 100_000 * SCALE] {
        f.at(STEP, market);
        assert_eq!(f.price(), Some(VALUE));
        assert_eq!(f.guard().lastprice(&f.asset()), None);
    }
}

#[test]
fn a_lasting_low_market_is_served_only_after_the_wait() {
    let f = Fixture::new();
    f.hold(STEP, WAIT, 60 * CENT);
    assert_eq!((f.price(), f.since()), (None, Some(STEP)));
    f.at(STEP + WAIT - 1, 60 * CENT);
    assert_eq!(f.price(), None);
    f.at(STEP + WAIT, 60 * CENT);
    assert_eq!(f.price(), Some(60 * CENT));
    // A true recovery is served once the low prices have left the window.
    let back = STEP + WAIT + STEP;
    f.hold(back, back + WINDOW - STEP, VALUE);
    assert_eq!((f.price(), f.since()), (None, None));
    f.at(back + WINDOW, VALUE);
    assert_eq!(f.price(), Some(VALUE));
}

#[test]
fn two_buckets_in_a_row_in_the_band_end_the_wait_and_one_does_not() {
    let f = Fixture::new();
    f.at(STEP, 60 * CENT);
    // Twice in one bucket is one moment.
    f.at(2 * STEP, 98 * CENT);
    f.at(2 * STEP + 1, 10 * SCALE);
    f.at(3 * STEP, 60 * CENT);
    assert_eq!(f.since(), Some(STEP));
    f.at(4 * STEP, 98 * CENT);
    f.at(5 * STEP, 98 * CENT);
    assert_eq!(f.since(), None);
    f.at(6 * STEP, 60 * CENT);
    assert_eq!(f.since(), Some(6 * STEP));
}

#[test]
fn a_recovery_stored_in_the_guard_alone_counts() {
    let f = Fixture::new();
    f.at(STEP, 60 * CENT);
    // Exactly the last price, so only the guard's history shows it.
    for bucket in [2, 3] {
        f.market(bucket * STEP, [VALUE; 2]);
        f.guard().refresh(&f.asset());
    }
    f.at(4 * STEP, 60 * CENT);
    assert_eq!(f.since(), Some(4 * STEP));
    f.hold(5 * STEP, 5 * STEP + WINDOW, 60 * CENT);
    let samples = f.observe().unwrap().samples.values();
    assert!(samples.iter().all(|s| s.high == 60 * CENT));
}

#[test]
fn a_gap_starts_the_clock_again() {
    let f = Fixture::new();
    f.at(STEP, 60 * CENT);
    f.at(STEP + GAP, 60 * CENT);
    assert_eq!(f.since(), Some(STEP));
    f.at(STEP + 2 * GAP + 1, 60 * CENT);
    assert_eq!(f.since(), Some(STEP + 2 * GAP + 1));
    // After the wait, the price also ends with the observations.
    let start = STEP + 2 * GAP + 1;
    f.hold(start, start + WAIT, 60 * CENT);
    f.market(start + WAIT + GAP, [60 * CENT; 2]);
    assert_eq!(f.price(), Some(60 * CENT));
    f.market(start + WAIT + GAP + 1, [60 * CENT; 2]);
    assert_eq!(f.price(), None);
}

#[test]
fn many_calls_or_calls_at_bucket_edges_gain_no_time() {
    let f = Fixture::new();
    // Three buckets touched within 302 seconds.
    for elapsed in [299, 300, 599, 600] {
        f.at(elapsed, 60 * CENT);
    }
    assert_eq!((f.price(), f.since()), (None, Some(299)));
    // A falling price in every ledger keeps one entry per bucket.
    for i in 1..=120 {
        f.at(600 + i * 5, 60 * CENT - i as i128);
    }
    assert_eq!(f.observe().unwrap().samples.len(), 5);
    assert_eq!(f.price(), None);
    // Entries leave with the window.
    f.hold(1_500, 1_500 + 2 * WINDOW, 60 * CENT);
    assert_eq!(f.observe().unwrap().samples.len(), 11);
}

#[test]
fn a_last_spike_down_does_not_lower_the_answer() {
    let f = Fixture::new();
    f.hold(STEP, WAIT, 60 * CENT);
    f.at(STEP + WAIT, 55 * CENT);
    assert_eq!(f.price(), Some(60 * CENT));
    // Further down, a loan at 0.60 would be worth more than the token: no price.
    f.at(STEP + WAIT + 1, 53 * CENT);
    assert_eq!(f.price(), None);
}

#[test]
fn an_ongoing_fall_never_serves_a_price_far_above_the_market() {
    let f = Fixture::new();
    f.hold(STEP, WAIT, 95 * CENT);
    f.hold(WAIT + STEP, WAIT + WINDOW, 50 * CENT);
    // The wait is long over, but 0.95 is still in the window.
    assert_eq!((f.price(), f.since()), (None, Some(STEP)));
    f.at(WAIT + WINDOW + STEP, 50 * CENT);
    assert_eq!(f.price(), Some(50 * CENT));
}

#[test]
fn the_answer_never_exceeds_a_value_that_came_down() {
    let f = Fixture::with(|c| c.nav.as_mut().unwrap().jump_tolerance_bps = 1_000);
    f.hold(STEP, WAIT, 96 * CENT);
    f.at(WAIT + STEP, 88 * CENT);
    f.publish(92 * CENT);
    assert_eq!(f.price(), Some(92 * CENT));
}

#[test]
fn feeds_that_differ_give_no_price_and_neither_run_nor_stop_the_clock() {
    let f = Fixture::new();
    // One false feed of two, in both directions: the other side is not known.
    for prices in [[10 * SCALE, VALUE], [CENT, VALUE]] {
        f.market(STEP, prices);
        f.observe();
        assert_eq!((f.since(), f.price()), (None, None));
    }
    f.at(STEP, 60 * CENT);
    f.market(2 * STEP, [60 * CENT, 70 * CENT]);
    assert_eq!(f.observe().unwrap().clear, START + STEP);
    f.at(3 * STEP, 60 * CENT);
    assert_eq!(f.since(), Some(STEP));
}

#[test]
fn every_other_halt_gives_no_price() {
    let halts: [fn(&Fixture); 4] = [
        |f| f.guard().admin_halt(&f.asset(), &true),
        |f| f.guard().issuer_flag(&f.asset(), &IssuerFlag::Frozen),
        |f| {
            f.guard()
                .issuer_flag(&f.asset(), &IssuerFlag::RedemptionsPaused)
        },
        // Feeds too old.
        |f| f.env.ledger().set_timestamp(START + STEP + WAIT + 1_801),
    ];
    for halt in halts {
        for (start, market) in [(STEP + WAIT, 10 * SCALE), (STEP, 60 * CENT)] {
            let f = Fixture::new();
            f.hold(start, STEP + WAIT, market);
            assert_eq!(f.price(), Some(market.min(VALUE)));
            halt(&f);
            assert_eq!(f.price(), None);
            f.observe();
            assert_eq!(f.price(), None);
            // The report still carries an old price.
            assert!(f.guard().status(&f.asset()).price > 0);
        }
    }
}

#[test]
fn a_stale_or_missing_value_gives_no_price() {
    let f = Fixture::new();
    for (start, market) in [(4 * DAY + STEP, 10 * SCALE), (5 * DAY, 60 * CENT)] {
        f.hold(start, start + WAIT, market);
        assert_eq!(f.price(), None);
    }
    let mut cfg = guard_config(&f.env, &f.feeds, &f.token);
    cfg.nav = None;
    f.guard().set_asset(&f.asset(), &cfg);
    f.market(6 * DAY, [VALUE, 2 * VALUE]);
    f.observe();
    assert_eq!(f.price(), None);
}

#[test]
fn a_value_that_jumped_is_not_lent_against_but_does_not_stop_the_clock() {
    let f = Fixture::new();
    f.at(STEP, 60 * CENT);
    // The issuer admits the loss. The guard's limit for one step keeps the old value.
    f.publish(60 * CENT);
    assert!(f.guard().pending_nav(&f.asset()).is_some());
    f.hold(2 * STEP, STEP + WAIT, 60 * CENT);
    assert_eq!(f.price(), Some(60 * CENT));
    // Pumping the market now does not bring back the old value.
    f.at(2 * STEP + WAIT, 10 * SCALE);
    assert_eq!(f.price(), Some(60 * CENT));
}

#[test]
fn a_false_value_is_limited_by_the_market_and_by_the_guards_steps() {
    let without_limit =
        || Fixture::with(|c| c.nav.as_mut().unwrap().jump_tolerance_bps = 1_000_000);
    // High: the market is the lower one.
    let f = without_limit();
    f.at(STEP, VALUE);
    f.publish(10 * SCALE);
    assert_eq!(f.price(), None);
    f.hold(STEP, STEP + WAIT, VALUE);
    assert_eq!(f.price(), Some(VALUE));
    // Low: served at once. Only the guard's limit for one step protects borrowers here.
    let f = without_limit();
    f.at(STEP, VALUE);
    f.publish(50 * CENT);
    assert_eq!(f.price(), Some(50 * CENT));
    // With the limit, a false high value changes nothing.
    let f = Fixture::new();
    f.at(STEP, VALUE);
    f.publish(10 * SCALE);
    assert_eq!(f.price(), Some(VALUE));
}

#[test]
fn both_false_at_the_same_price_is_not_stopped() {
    let f = Fixture::with(|c| c.nav.as_mut().unwrap().jump_tolerance_bps = 1_000_000);
    f.at(STEP, 10 * SCALE);
    f.publish(10 * SCALE);
    assert_eq!(f.price(), Some(10 * SCALE));
}

#[test]
fn doubts_about_the_market_stop_only_the_low_price() {
    // A closed exchange, and a market without enough trades.
    let doubts: [fn(&mut guard::AssetConfig); 2] = [
        |c| {
            c.schedule = guard::Schedule {
                always_open: false,
                weekday_mask: 127,
                open_minute: 0,
                close_minute: 5,
            }
        },
        |c| {
            c.attesters = vec![c.sources.env(), c.issuer.clone()];
            c.min_attesters = 1;
        },
    ];
    for doubt in doubts {
        let f = Fixture::with(doubt);
        f.at(STEP, 10 * SCALE);
        assert_eq!(f.price(), Some(VALUE));
        f.hold(2 * STEP, 2 * STEP + WAIT, 60 * CENT);
        assert_eq!((f.price(), f.since()), (None, None));
    }
}

#[test]
fn a_challenge_stops_neither_side() {
    let f = Fixture::new();
    f.guard().set_challenge_flag(&f.asset(), &true);
    f.at(STEP, 10 * SCALE);
    assert_eq!(f.price(), Some(VALUE));
    f.hold(2 * STEP, 2 * STEP + WAIT, 60 * CENT);
    assert_eq!(f.price(), Some(60 * CENT));
}

#[test]
fn a_token_that_is_not_listed_gets_the_guards_answer() {
    let f = Fixture::new();
    let loan = Asset::Stellar(f.loan.clone());
    let mut cfg = guard_config(&f.env, &f.feeds, &f.loan);
    cfg.nav = Some(guard::NavConfig {
        publishers: vec![&f.env, f.publishers[0].clone()],
        nav_quorum: 1,
        max_age_secs: DAY,
        quote: guard::Quote::Usd,
        expected_daily_accrual_bps: 0,
        jump_tolerance_bps: 0,
        nav_agree_bps: 0,
    });
    let guard_asset = guard::Asset::Stellar(f.loan.clone());
    f.guard().set_asset(&guard_asset, &cfg);
    f.guard()
        .publish_nav(&guard_asset, &f.publishers[0], &VALUE, &START);
    assert_eq!(f.client().lastprice(&loan).unwrap().price, VALUE);
    // An old round is not served either.
    f.market(601, [VALUE; 2]);
    f.set(&f.loan, [VALUE + VALUE / 1_000; 2]);
    f.env.ledger().set_timestamp(START + 1_202);
    let live = f.client().lastprice(&loan).unwrap();
    assert_eq!(
        (live.price, live.timestamp),
        (VALUE + VALUE / 1_000, START + 1_200)
    );
    // A debt at the lower price could be repaid for less than it is worth.
    f.set(&f.loan, [10 * SCALE; 2]);
    f.guard().refresh(&guard_asset);
    assert_eq!(f.client().lastprice(&loan), None);
    assert_eq!(
        f.client().try_observe(&loan),
        Err(Ok(Error::NotCollateral.into()))
    );
    let unknown = Asset::Stellar(f.admin.clone());
    assert_eq!(f.client().lastprice(&unknown), None);
}

#[test]
fn the_other_sep40_reads_are_the_guards() {
    let f = Fixture::new();
    let asset = Asset::Stellar(f.token.clone());
    f.at(STEP, 10 * SCALE);
    let c = f.client();
    assert_eq!((c.decimals(), c.resolution()), (14, 300));
    assert_eq!(c.base(), Asset::Other(symbol_short!("USD")));
    assert_eq!(c.assets().len(), 2);
    assert_eq!(c.price(&asset, &START).unwrap().price, VALUE);
    assert_eq!(c.price(&asset, &(START + STEP)), None);
    assert_eq!(c.prices(&asset, &5).unwrap().len(), 1);
    // A pool refuses a price older than a day.
    assert_eq!(c.lastprice(&asset).unwrap().timestamp, START + STEP);
}

#[test]
fn settings_out_of_range_are_refused() {
    let f = Fixture::new();
    let list = vec![&f.env, Asset::Stellar(f.token.clone())];
    let none = Vec::<Asset>::new(&f.env);
    for (list, wait, window, gap, drop) in [
        (&none, WAIT, WINDOW, GAP, DROP),
        (&list, WAIT, WINDOW, 599, DROP),
        (&list, WAIT, 7_200, 3_601, DROP),
        (&list, WAIT, GAP, GAP, DROP),
        (&list, DAY, 7_201, GAP, DROP),
        (&list, 4 * GAP - 1, WINDOW, GAP, DROP),
        (&list, 7_199, 7_200, GAP, DROP),
        (&list, DAY + 1, WINDOW, GAP, DROP),
        (&list, WAIT, WINDOW, GAP, 10_000),
    ] {
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let settings = (&f.guard, list, wait, window, gap, drop);
            f.env.register(CollateralPrice, settings)
        }));
        assert!(refused.is_err(), "{wait} {window} {gap} {drop}");
    }
}

#[test]
fn the_memory_is_stored_as_long_as_the_guards_data() {
    let f = Fixture::new();
    f.at(STEP, 60 * CENT);
    let ttl = f.env.as_contract(&f.oracle, || {
        let key = crate::Key::Low(Asset::Stellar(f.token.clone()));
        f.env.storage().persistent().get_ttl(&key)
    });
    assert_eq!(ttl, crate::TTL_TARGET);
}

/// What a shorter wait costs an attacker: false samples that nobody else's trade replaces. A feed that
/// repeats its last price with a new time needs only one trade, see `one_feed`.
#[test]
fn false_samples_needed_for_each_wait() {
    for (wait, needed) in [(3_600, 2), (7_200, 3), (14_400, 6)] {
        let mut f = Fixture::new();
        let asset = Asset::Stellar(f.token.clone());
        let settings = (&f.guard, vec![&f.env, asset], wait, WINDOW, GAP, DROP);
        f.oracle = f.env.register(CollateralPrice, settings);
        let mut samples = 0;
        for elapsed in (STEP..=STEP + wait).step_by(STEP as usize) {
            f.env.ledger().set_timestamp(START + elapsed);
            // The feeds serve a sample for 1,800 seconds and the wait survives 900 without one.
            if (elapsed - STEP) % 2_700 == 0 {
                f.set(&f.token, [60 * CENT; 2]);
                samples += 1;
            }
            f.observe();
            assert_eq!(f.price().is_some(), elapsed == STEP + wait);
        }
        assert_eq!(samples, needed);
    }
}

#[test]
fn reason_bits_match_the_guard() {
    assert_eq!(
        [
            wire::SOURCES_LOW,
            wire::NO_SOURCES,
            wire::DISPERSION,
            wire::NAV_DEVIATION,
            wire::NAV_JUMP,
            wire::CLOSED_MARKET_MOVE,
            wire::SNAPSHOT_STALE,
            wire::THIN_MARKET,
            wire::CHALLENGED,
            wire::FALLBACK_PRICE,
            wire::NAV_DISAGREE,
        ],
        [
            guard::SOURCES_LOW,
            guard::NO_SOURCES,
            guard::DISPERSION,
            guard::NAV_DEVIATION,
            guard::NAV_JUMP,
            guard::CLOSED_MARKET_MOVE,
            guard::SNAPSHOT_STALE,
            guard::THIN_MARKET,
            guard::CHALLENGED,
            guard::FALLBACK_PRICE,
            guard::NAV_DISAGREE,
        ]
    );
}
