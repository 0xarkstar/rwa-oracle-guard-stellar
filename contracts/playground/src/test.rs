use crate::{
    Error, FeedAnswer, GuardAnswer, Outcome, Parts, Playground, PlaygroundClient, State, MAX_PRICE,
    NAV, SCALE,
};
use guard::{Guard, GuardClient, FALLBACK_PRICE, NAV_DEVIATION};
use mocks::{MockOracle, MockOracleClient};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Events, Ledger},
    vec, Address, Env, Event, Symbol, Vec,
};

const DAY: u64 = 86_400;
const MONDAY: u64 = 20_003 * DAY; // 2024-10-07, 00:00 UTC

fn asset(env: &Env) -> guard::Asset {
    guard::Asset::Other(Symbol::new(env, "tUSTRY"))
}

struct Fixture {
    env: Env,
    parts: Parts,
    playground: Address,
}

impl Fixture {
    // The same steps and limits as scripts/src/playground/deploy.ts.
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(MONDAY);
        let playground = Address::generate(&env);
        let deployer = Address::generate(&env);
        let feed_a = env.register(MockOracle, ());
        let feed_b = env.register(MockOracle, ());
        env.mock_all_auths();
        let feed = |contract: &Address| guard::Feed {
            source: guard::Source::Sep40(guard::Sep40 {
                contract: contract.clone(),
                asset: asset(&env),
            }),
            max_age_secs: 900,
        };
        let guard = |nav| {
            let id = env.register(Guard, (&deployer, &feed_a, &1u64));
            let client = GuardClient::new(&env, &id);
            client.set_asset(
                &asset(&env),
                &guard::AssetConfig {
                    sources: vec![&env, feed(&feed_a), feed(&feed_b)],
                    fx: Vec::new(&env),
                    token: None,
                    watch_holders: Vec::new(&env),
                    nav,
                    thresholds: guard::Thresholds {
                        max_fallback_age_secs: 3600,
                        min_sources: 2,
                        max_dispersion_bps: 50,
                        nav_dev_caution_bps: 50,
                        nav_dev_halt_bps: 300,
                        snapshot_max_age_secs: 3600,
                        min_volume_24h_usd: 0,
                        min_trades_24h: 0,
                        closed_move_bps: 50,
                    },
                    schedule: guard::Schedule {
                        always_open: true,
                        weekday_mask: 127,
                        open_minute: 0,
                        close_minute: 1440,
                    },
                    attesters: Vec::new(&env),
                    min_attesters: 0,
                    issuer: feed_a.clone(),
                    challenge_contract: None,
                },
            );
            client.propose_admin(&playground);
            id
        };
        let parts = Parts {
            guard_without_nav: guard(None),
            guard_with_nav: guard(Some(guard::NavConfig {
                publishers: vec![&env, playground.clone()],
                nav_quorum: 1,
                max_age_secs: 4 * DAY,
                quote: guard::Quote::Usd,
                expected_daily_accrual_bps: 1,
                jump_tolerance_bps: 20,
                nav_agree_bps: 10,
            })),
            feed_a,
            feed_b,
        };
        // From here on nobody signs anything: visitors have no role and need none.
        env.set_auths(&[]);
        env.ledger().set_timestamp(MONDAY + 1);
        env.register_at(&playground, Playground, (parts.clone(),));
        Self {
            env,
            parts,
            playground,
        }
    }

    fn client(&self) -> PlaygroundClient<'_> {
        PlaygroundClient::new(&self.env, &self.playground)
    }

    fn at(&self, timestamp: u64) -> &Self {
        self.env.ledger().set_timestamp(timestamp);
        self
    }

    fn feeds(&self) -> [i128; 2] {
        [&self.parts.feed_a, &self.parts.feed_b].map(|id| {
            MockOracleClient::new(&self.env, id)
                .lastprice(&mocks::Asset::Other(Symbol::new(&self.env, "tUSTRY")))
                .unwrap()
                .price
        })
    }

    // The two unguarded answers follow the attacker, whatever the guard with the NAV does.
    fn attack(&self, price: i128) -> GuardAnswer {
        let outcome = self.client().attack(&price);
        let would_lend = price * 9 / 10;
        assert_eq!(
            outcome,
            Outcome {
                attack_price: price,
                nav: SCALE,
                collateral_factor_bps: 9_000,
                single_feed: FeedAnswer { price, would_lend },
                guard_without_nav: normal(price),
                guard_with_nav: outcome.guard_with_nav.clone(),
                timestamp: self.env.ledger().timestamp(),
            }
        );
        assert_eq!(self.feeds(), [NAV, NAV]);
        outcome.guard_with_nav
    }
}

fn normal(price: i128) -> GuardAnswer {
    GuardAnswer {
        price: Some(price),
        state: State::Normal,
        reasons: 0,
        would_lend: price * 9 / 10,
    }
}

fn caution(price: i128) -> GuardAnswer {
    GuardAnswer {
        state: State::Caution,
        reasons: NAV_DEVIATION,
        ..normal(price)
    }
}

fn halt() -> GuardAnswer {
    GuardAnswer {
        price: None,
        state: State::Halt,
        reasons: NAV_DEVIATION | FALLBACK_PRICE,
        would_lend: 0,
    }
}

#[test]
fn honest_price_is_served_by_all_three() {
    assert_eq!(Fixture::new().attack(NAV), normal(NAV));
}

#[test]
fn false_prices_reach_everything_but_the_guard_with_the_nav() {
    let f = Fixture::new();
    assert_eq!(f.attack(10 * SCALE), halt());
    assert_eq!(f.attack(SCALE / 10), halt());
}

#[test]
fn the_nav_band_is_exact_on_both_sides() {
    let f = Fixture::new();
    let bp = SCALE / 10_000;
    for sign in [1, -1] {
        let edge = NAV + sign * 50 * bp;
        assert_eq!(f.attack(edge), normal(edge));
        assert_eq!(f.attack(edge + sign), caution(edge));
        let last = NAV + sign * 300 * bp;
        assert_eq!(f.attack(last), caution(edge));
        assert_eq!(f.attack(last + sign), halt());
    }
}

#[test]
fn input_is_bounded() {
    let f = Fixture::new();
    for price in [i128::MIN, -1, 0, MAX_PRICE + 1, i128::MAX] {
        assert_eq!(
            f.client().try_attack(&price).unwrap_err().unwrap(),
            Error::InvalidPrice.into()
        );
    }
    assert_eq!(f.attack(1), halt());
    assert_eq!(f.attack(MAX_PRICE), halt());
}

#[test]
fn emits_the_returned_outcome() {
    let f = Fixture::new();
    let outcome = f.client().attack(&(10 * SCALE));
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.playground),
        [crate::Attacked { outcome }.to_xdr(&f.env, &f.playground)]
    );
}

#[test]
fn two_calls_in_one_ledger_do_not_disturb_each_other() {
    let f = Fixture::new();
    // Also in the ledger in which the NAV is due again.
    for ts in [MONDAY + 1, MONDAY + 1 + DAY] {
        f.at(ts);
        assert_eq!(f.attack(10 * SCALE), halt());
        assert_eq!(f.attack(SCALE / 2), halt());
        assert_eq!(f.attack(NAV), normal(NAV));
    }
}

#[test]
fn the_answer_does_not_depend_on_the_hour_or_the_day() {
    let f = Fixture::new();
    for hour in 1..=24 * 8 {
        f.at(MONDAY + hour * 3600);
        // The test host adds up its own bookkeeping over all calls.
        f.env.cost_estimate().budget().reset_unlimited();
        assert_eq!(f.attack(10 * SCALE), halt());
        assert_eq!(f.attack(NAV + NAV / 100), caution(NAV + NAV / 200));
    }
}

#[test]
fn rounds_stored_by_a_stranger_change_nothing() {
    let f = Fixture::new();
    for price in [5 * SCALE, NAV + NAV / 200] {
        for feed in [&f.parts.feed_a, &f.parts.feed_b] {
            MockOracleClient::new(&f.env, feed).set_sep(
                &mocks::Asset::Other(Symbol::new(&f.env, "tUSTRY")),
                &mocks::PriceData {
                    price,
                    timestamp: MONDAY + 1,
                },
                &7,
            );
        }
        for guard in [&f.parts.guard_without_nav, &f.parts.guard_with_nav] {
            GuardClient::new(&f.env, guard).refresh(&asset(&f.env));
        }
        assert_eq!(f.attack(10 * SCALE), halt());
        assert_eq!(f.attack(NAV), normal(NAV));
    }
}

#[test]
fn the_guards_have_no_admin_who_can_act() {
    let f = Fixture::new();
    for id in [&f.parts.guard_without_nav, &f.parts.guard_with_nav] {
        let guard = GuardClient::new(&f.env, id);
        assert!(guard.setup_finalized());
        assert!(guard.try_admin_halt(&asset(&f.env), &true).is_err());
        assert!(guard.try_guardian_halt(&asset(&f.env)).is_err());
        assert!(guard
            .try_issuer_flag(&asset(&f.env), &guard::IssuerFlag::Frozen)
            .is_err());
    }
}

#[test]
fn works_after_a_year_without_calls() {
    let f = Fixture::new();
    f.env
        .ledger()
        .set_sequence_number(f.env.ledger().sequence() + 365 * 17_280);
    f.at(MONDAY + 365 * DAY);
    // Every entry has expired. The host restores them within the call, as the network does.
    let outcome = f.client().attack(&(10 * SCALE));
    assert!(f.env.cost_estimate().resources().disk_read_entries > 0);
    assert_eq!(outcome.guard_with_nav, halt());
    assert_eq!(f.attack(NAV), normal(NAV));
}
