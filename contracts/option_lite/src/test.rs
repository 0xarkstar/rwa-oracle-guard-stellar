use super::*;
use soroban_sdk::{symbol_short, testutils::Ledger};

#[path = "../../consumer_fixture.rs"]
mod fixture;
use fixture::*;

const BUCKET: u64 = NOW + 300;
const EXPIRY: u64 = BUCKET + 33;
const CAP: i128 = 10_000_000;
const PREMIUM: i128 = 1_000_000;
const DEPOSIT: i128 = 4 * CAP;

impl Fixture {
    fn option(&self) -> OptionLiteClient<'_> {
        let address = self.env.register(OptionLite, (&self.admin,));
        OptionLiteClient::new(&self.env, &address)
    }

    fn spec(&self, oracle_kind: OracleKind) -> CallSpec {
        CallSpec {
            oracle: match oracle_kind {
                OracleKind::Guard => self.guard.clone(),
                OracleKind::Sep40Only => self.feed.clone(),
            },
            oracle_kind,
            asset: Asset::Other(symbol_short!("RWA")),
            strike: PAR,
            expiry_ts: EXPIRY,
            collateral: self.token.clone(),
            premium_per_unit: PREMIUM,
            cap: CAP,
            capacity: 4,
            settle_window_secs: 600,
            max_defer_secs: 900,
        }
    }
}

#[test]
fn naive_call_pays_on_pump_guarded_defers() {
    let f = Fixture::new();
    let c = f.option();
    let raw = c.create_series(&f.admin, &f.spec(OracleKind::Sep40Only));
    let guarded = c.create_series(&f.admin, &f.spec(OracleKind::Guard));
    for id in [raw, guarded] {
        c.buy(&f.alice, &id, &2);
    }
    let pump = PAR + 200 * BP;
    assert_eq!(f.refresh(EXPIRY, pump), guard::State::Caution);
    assert_eq!(c.settle(&raw), Status::Settled(pump));
    assert_eq!(c.exercise(&f.alice, &raw), 2 * CAP);
    assert_eq!(f.balance(&f.alice), 1_000_000_000 - 4 * PREMIUM + 2 * CAP);
    assert_eq!(c.reclaim(&f.admin, &raw), DEPOSIT + 2 * PREMIUM - 2 * CAP);
    assert_eq!(c.settle(&guarded), Status::Deferred);
    assert_eq!(
        c.try_exercise(&f.alice, &guarded),
        Err(Ok(Error::NotFinal.into()))
    );
    assert_eq!(
        c.try_reclaim(&f.admin, &guarded),
        Err(Ok(Error::NotFinal.into()))
    );
    assert_eq!(f.balance(&c.address), DEPOSIT + 2 * PREMIUM);
}

#[test]
fn open_bucket_cannot_settle() {
    let f = Fixture::new();
    let c = f.option();
    let spec = f.spec(OracleKind::Guard);
    let early = c.create_series(&f.admin, &spec);
    let late = c.create_series(&f.admin, &spec);
    for id in [early, late] {
        c.buy(&f.alice, &id, &1);
    }
    assert_eq!(f.refresh(EXPIRY, PAR + 50 * BP), guard::State::Normal);
    assert_eq!(c.settle(&early), Status::Deferred);
    assert_eq!(
        f.refresh(BUCKET + 200, PAR + 200 * BP),
        guard::State::Caution
    );
    assert_eq!(f.refresh(BUCKET + 300, PAR - BP), guard::State::Normal);
    f.env.ledger().set_timestamp(BUCKET + 599);
    assert_eq!(c.settle(&early), Status::Deferred);
    f.env.ledger().set_timestamp(BUCKET + 600);
    for id in [early, late] {
        assert_eq!(c.settle(&id), Status::Settled(PAR - BP));
        assert_eq!(c.exercise(&f.alice, &id), 0);
    }
}

#[test]
fn single_bucket_ending_at_deadline_pays_itm_buyer() {
    let f = Fixture::new();
    let c = f.option();
    let mut spec = f.spec(OracleKind::Guard);
    spec.expiry_ts = BUCKET;
    spec.settle_window_secs = 300;
    spec.max_defer_secs = 300;
    let id = c.create_series(&f.admin, &spec);
    c.buy(&f.alice, &id, &1);
    let price = PAR + 50 * BP;
    assert_eq!(f.refresh(BUCKET, price), guard::State::Normal);
    assert_eq!(c.settle(&id), Status::Deferred);
    f.env.ledger().set_timestamp(BUCKET + 299);
    assert_eq!(c.settle(&id), Status::Deferred);
    f.env.ledger().set_timestamp(BUCKET + 300);
    assert_eq!(c.settle(&id), Status::Settled(price));
    assert_eq!(c.exercise(&f.alice, &id), 5_000_000);
}

#[test]
fn first_normal_is_independent_of_settle_time_until_cutoff() {
    let f = Fixture::new();
    let c = f.option();
    let mut spec = f.spec(OracleKind::Guard);
    spec.capacity = 1;
    spec.settle_window_secs = 900;
    let ids: [u64; 64] = core::array::from_fn(|_| c.create_series(&f.admin, &spec));
    let first = PAR + 40 * BP;
    assert_eq!(f.refresh(EXPIRY, PAR + 200 * BP), guard::State::Caution);
    assert_eq!(c.settle(&ids[0]), Status::Deferred);
    assert_eq!(f.refresh(BUCKET + 300, first), guard::State::Normal);
    assert_eq!(c.settle(&ids[0]), Status::Deferred);
    assert_eq!(f.refresh(BUCKET + 600, PAR - BP), guard::State::Normal);
    let times = [BUCKET + 600, BUCKET + 900, EXPIRY + spec.max_defer_secs]
        .into_iter()
        .chain((4..63).map(|i| BUCKET + i * 300))
        .chain([BUCKET + 63 * 300 - 1]);
    for (id, ts) in ids.iter().zip(times) {
        f.env.ledger().set_timestamp(ts);
        assert_eq!(c.settle(id), Status::Settled(first), "t={ts}");
    }
    f.env.ledger().set_timestamp(BUCKET + 63 * 300);
    assert_eq!(c.settle(&ids[63]), Status::Void);
}

#[test]
fn first_normal_after_halt_reserves_itm_payouts_across_reclaim() {
    let f = Fixture::new();
    let c = f.option();
    let mut spec = f.spec(OracleKind::Guard);
    spec.settle_window_secs = 900;
    let id = c.create_series(&f.admin, &spec);
    assert_eq!(f.balance(&f.admin), 1_000_000_000 - DEPOSIT);
    c.buy(&f.alice, &id, &1);
    c.buy(&f.bob, &id, &1);
    c.buy(&f.alice, &id, &1);
    assert_eq!(f.balance(&c.address), DEPOSIT + 3 * PREMIUM);
    assert_eq!(f.refresh(EXPIRY, PAR + 600 * BP), guard::State::Halt);
    assert_eq!(c.settle(&id), Status::Deferred);
    let first = PAR + 50 * BP;
    assert_eq!(f.refresh(BUCKET + 300, first), guard::State::Normal);
    assert_eq!(f.refresh(BUCKET + 600, PAR), guard::State::Normal);
    assert_eq!(c.settle(&id), Status::Settled(first));
    // Half of one USD per unit, at seven token decimals.
    let per_unit = 5_000_000;
    assert_eq!(c.exercise(&f.bob, &id), per_unit);
    assert_eq!(
        c.reclaim(&f.admin, &id),
        DEPOSIT + 3 * PREMIUM - 3 * per_unit
    );
    assert_eq!(f.balance(&c.address), 2 * per_unit);
    assert_eq!(c.exercise(&f.alice, &id), 2 * per_unit);
    assert_eq!(f.balance(&c.address), 0);
    assert_eq!(
        c.try_exercise(&f.alice, &id),
        Err(Ok(Error::NoUnits.into()))
    );
    assert_eq!(
        c.try_reclaim(&f.admin, &id),
        Err(Ok(Error::AlreadyReclaimed.into()))
    );
    assert_eq!(c.try_settle(&id), Err(Ok(Error::Finalized.into())));
}

#[test]
fn otm_uses_expiry_bucket_even_if_next_round_is_itm() {
    let f = Fixture::new();
    let c = f.option();
    let id = c.create_series(&f.admin, &f.spec(OracleKind::Guard));
    c.buy(&f.alice, &id, &4);
    f.refresh(BUCKET, PAR - BP);
    f.refresh(BUCKET + 300, PAR + BP);
    assert_eq!(c.settle(&id), Status::Settled(PAR - BP));
    assert_eq!(c.exercise(&f.alice, &id), 0);
    assert_eq!(c.reclaim(&f.admin, &id), DEPOSIT + 4 * PREMIUM);
    assert_eq!(f.balance(&c.address), 0);
}

#[test]
fn caution_through_window_voids_and_refunds_each_buyer_once() {
    let f = Fixture::new();
    let c = f.option();
    let id = c.create_series(&f.admin, &f.spec(OracleKind::Guard));
    c.buy(&f.alice, &id, &1);
    c.buy(&f.bob, &id, &3);
    for ts in [EXPIRY, BUCKET + 300] {
        assert_eq!(f.refresh(ts, PAR + 200 * BP), guard::State::Caution);
        assert_eq!(c.settle(&id), Status::Deferred);
    }
    assert_eq!(f.refresh(BUCKET + 600, PAR + BP), guard::State::Normal);
    assert_eq!(c.settle(&id), Status::Deferred);
    f.env.ledger().set_timestamp(EXPIRY + 900);
    assert_eq!(c.settle(&id), Status::Void);
    assert_eq!(c.reclaim(&f.admin, &id), DEPOSIT);
    assert_eq!(f.balance(&c.address), 4 * PREMIUM);
    assert_eq!(c.exercise(&f.alice, &id), PREMIUM);
    assert_eq!(c.exercise(&f.bob, &id), 3 * PREMIUM);
    assert_eq!(c.try_exercise(&f.bob, &id), Err(Ok(Error::NoUnits.into())));
    for who in [&f.admin, &f.alice, &f.bob] {
        assert_eq!(f.balance(who), 1_000_000_000);
    }
    assert_eq!(f.balance(&c.address), 0);
}

#[test]
fn sales_respect_capacity_and_close_before_expiry_price_is_visible() {
    let f = Fixture::new();
    let c = f.option();
    let id = c.create_series(&f.admin, &f.spec(OracleKind::Guard));
    c.buy(&f.alice, &id, &3);
    for units in [-1, 0, 2, i128::MAX] {
        assert_eq!(
            c.try_buy(&f.bob, &id, &units),
            Err(Ok(Error::InvalidUnits.into()))
        );
    }
    assert_eq!(c.series(&id).sold, 3);
    assert_eq!(f.balance(&c.address), DEPOSIT + 3 * PREMIUM);
    f.env.ledger().set_timestamp(BUCKET);
    assert_eq!(c.try_buy(&f.bob, &id, &1), Err(Ok(Error::Closed.into())));
    assert_eq!(c.try_settle(&id), Err(Ok(Error::TooEarly.into())));
}

#[test]
fn guard_window_and_retention_limits_are_measured_from_expiry_bucket() {
    let f = Fixture::new();
    let c = f.option();
    let mut spec = f.spec(OracleKind::Guard);
    for (window, defer) in [
        (299, 900),
        (600, 599),
        (32 * 300 + 1, 10_000),
        (600, 63 * 300),
    ] {
        spec.settle_window_secs = window;
        spec.max_defer_secs = defer;
        assert_eq!(
            c.try_create_series(&f.admin, &spec),
            Err(Ok(Error::InvalidSpec.into()))
        );
    }
    spec.max_defer_secs = 63 * 300 - 1;
    let id = c.create_series(&f.admin, &spec);
    f.refresh(EXPIRY, PAR + BP);
    f.env.ledger().set_timestamp(BUCKET + 63 * 300);
    assert_eq!(c.settle(&id), Status::Void);
}

#[test]
fn failed_window_read_defers_until_history_cutoff() {
    let f = Fixture::new();
    let c = f.option();
    let mut spec = f.spec(OracleKind::Guard);
    spec.oracle = f.feed.clone(); // Has metadata but no round_at.
    let id = c.create_series(&f.admin, &spec);
    f.env.ledger().set_timestamp(EXPIRY + spec.max_defer_secs);
    assert_eq!(c.settle(&id), Status::Deferred);
    f.env.ledger().set_timestamp(BUCKET + 63 * 300);
    assert_eq!(c.settle(&id), Status::Void);
}

#[test]
fn missing_raw_expiry_price_never_uses_a_later_quote() {
    let f = Fixture::new();
    let c = f.option();
    let id = c.create_series(&f.admin, &f.spec(OracleKind::Sep40Only));
    f.refresh(BUCKET + 300, PAR + BP);
    assert_eq!(c.settle(&id), Status::Deferred);
    f.env.ledger().set_timestamp(EXPIRY + 901);
    assert_eq!(c.settle(&id), Status::Void);
}

#[test]
fn writes_require_the_named_signer_and_settle_is_public() {
    let f = Fixture::new();
    let c = f.option();
    let spec = f.spec(OracleKind::Guard);
    assert_eq!(
        c.try_create_series(&f.alice, &spec),
        Err(Ok(Error::Unauthorized.into()))
    );
    f.env.set_auths(&[]);
    assert!(c.try_create_series(&f.admin, &spec).is_err());
    f.env.mock_all_auths();
    let id = c.create_series(&f.admin, &spec);
    assert_eq!(f.env.auths()[0].0, f.admin);
    f.env.set_auths(&[]);
    assert!(c.try_buy(&f.alice, &id, &1).is_err());
    f.env.mock_all_auths();
    c.buy(&f.alice, &id, &1);
    assert_eq!(f.env.auths()[0].0, f.alice);
    f.refresh(EXPIRY, PAR + BP);
    f.env.ledger().set_timestamp(BUCKET + 300);
    f.env.set_auths(&[]);
    assert_eq!(c.settle(&id), Status::Settled(PAR + BP));
    assert!(c.try_exercise(&f.alice, &id).is_err());
    assert!(c.try_reclaim(&f.admin, &id).is_err());
    f.env.mock_all_auths();
    assert_eq!(
        c.try_reclaim(&f.alice, &id),
        Err(Ok(Error::Unauthorized.into()))
    );
    c.exercise(&f.alice, &id);
    assert_eq!(f.env.auths()[0].0, f.alice);
    c.reclaim(&f.admin, &id);
    assert_eq!(f.env.auths()[0].0, f.admin);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn constructor_requires_admin_auth() {
    let f = Fixture::new();
    let hash = f.env.upload(OptionLite);
    f.env.set_auths(&[]);
    f.env.as_contract(&f.feed, || {
        f.env
            .deployer()
            .with_current_contract([0; 32])
            .deploy_contract(soroban_sdk::ContractExecutable::Wasm(hash), (&f.admin,));
    });
}
