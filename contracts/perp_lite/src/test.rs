#[path = "../../consumer_fixture.rs"]
mod fixture;

use super::*;
use fixture::*;
use guard::State;
use soroban_sdk::{
    events::Event,
    symbol_short,
    testutils::{Events, Ledger},
};

impl Fixture {
    fn client(&self) -> PerpLiteClient<'_> {
        let address = self.env.register(PerpLite, (&self.admin,));
        PerpLiteClient::new(&self.env, &address)
    }

    fn spec(&self, oracle_kind: OracleKind) -> PerpSpec {
        PerpSpec {
            oracle: match oracle_kind {
                OracleKind::Guard => self.guard.clone(),
                OracleKind::Sep40Only => self.feed.clone(),
            },
            oracle_kind,
            asset: Asset::Other(symbol_short!("RWA")),
            collateral: self.token.clone(),
            max_leverage_bps: 500_000,
            maintenance_margin_bps: 150,
            liquidation_fee_bps: 50,
        }
    }

    fn paused(&self, c: &PerpLiteClient, id: u64) {
        assert_eq!(
            c.liquidate(&self.bob, &id, &self.alice),
            Liquidation::Err(LiquidationError::OraclePaused)
        );
        let event = OraclePaused {
            id,
            user: self.alice.clone(),
            keeper: self.bob.clone(),
        };
        assert_eq!(
            self.env
                .events()
                .all()
                .filter_by_contract(&c.address)
                .events(),
            &[event.to_xdr(&self.env, &c.address)]
        );
    }
}

#[test]
fn naive_perp_liquidates_on_pump_guarded_refuses() {
    let f = Fixture::new();
    let c = f.client();
    let guarded = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    let naive = c.create_market(&f.admin, &f.spec(OracleKind::Sep40Only));
    assert_eq!(f.refresh(NOW, PAR), State::Normal);
    for id in [guarded, naive] {
        c.open(&f.alice, &id, &false, &250, &10_000);
        assert_eq!(
            c.try_liquidate(&f.bob, &id, &f.alice),
            Err(Ok(Error::Healthy.into()))
        );
    }
    let pos = c.position(&guarded, &f.alice);
    assert_eq!(f.refresh(NOW + 300, PAR + 200 * BP), State::Caution);
    f.paused(&c, guarded);
    assert_eq!(c.liquidate(&f.bob, &naive, &f.alice), Liquidation::Paid(50));
    assert_eq!(c.position(&naive, &f.alice), None);
    assert_eq!(c.market(&naive).vault, 200);
    assert_eq!(f.balance(&f.bob), 1_000_000_050);
    assert_eq!(f.refresh(NOW + 600, PAR + 600 * BP), State::Halt);
    f.paused(&c, guarded);
    assert_eq!(
        c.try_close(&f.alice, &guarded, &0),
        Err(Ok(Error::OraclePaused.into()))
    );
    assert_eq!(
        c.try_open(&f.bob, &guarded, &true, &250, &10_000),
        Err(Ok(Error::OraclePaused.into()))
    );
    assert_eq!(c.position(&guarded, &f.alice), pos);
    assert_eq!(f.balance(&c.address), 450);
    f.refresh(NOW + 900, PAR);
    assert_eq!(c.close(&f.alice, &guarded, &0), 250);
}

#[test]
fn caution_blocks_open_and_closes_at_served_price() {
    let f = Fixture::new();
    let c = f.client();
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    f.refresh(NOW, PAR);
    c.deposit(&f.admin, &id, &100);
    c.open(&f.alice, &id, &true, &500, &10_000);
    assert_eq!(f.refresh(NOW + 300, PAR + 300 * BP), State::Caution);
    assert_eq!(
        c.try_open(&f.bob, &id, &true, &500, &10_000),
        Err(Ok(Error::OraclePaused.into()))
    );
    assert_eq!(c.close(&f.alice, &id, &0), 600);
    assert_eq!(f.balance(&c.address), 0);
    assert_eq!(f.balance(&f.alice), 1_000_000_100);
}

#[test]
fn normal_liquidation_checks_mark_margin_and_splits_equity() {
    let f = Fixture::new();
    let c = f.client();
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    f.refresh(NOW, PAR);
    c.open(&f.alice, &id, &false, &200, &10_000);
    assert_eq!(f.refresh(NOW + 300, PAR + 49 * BP), State::Normal);
    assert_eq!(
        c.try_liquidate(&f.bob, &id, &f.alice),
        Err(Ok(Error::Healthy.into()))
    );
    // 150 equity is below 1.5% of 10,050, even though it equals 1.5% of entry.
    f.env.ledger().set_timestamp(NOW + 600);
    f.quote(PAR + 50 * BP, NOW + 600);
    assert_eq!(f.guard().evaluate(&asset()).state, State::Normal);
    assert_eq!(c.liquidate(&f.bob, &id, &f.alice), Liquidation::Paid(50));
    assert_eq!(f.balance(&f.alice), 999_999_900);
    assert_eq!(f.balance(&f.bob), 1_000_000_050);
    assert_eq!(c.market(&id).vault, 50);
    assert_eq!(f.balance(&c.address), 50);
    assert_eq!(
        c.try_liquidate(&f.bob, &id, &f.alice),
        Err(Ok(Error::NoPosition.into()))
    );
}

#[test]
fn equality_is_healthy_and_losses_stop_at_collateral() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Sep40Only);
    spec.maintenance_margin_bps = 200;
    let id = c.create_market(&f.admin, &spec);
    c.open(&f.alice, &id, &true, &200, &10_000);
    assert_eq!(
        c.try_liquidate(&f.bob, &id, &f.alice),
        Err(Ok(Error::Healthy.into()))
    );
    f.quote(PAR / 2, NOW);
    assert_eq!(c.liquidate(&f.bob, &id, &f.alice), Liquidation::Paid(0));
    c.withdraw(&f.admin, &id, &200);
    assert_eq!(f.balance(&c.address), 0);
}

#[test]
fn empty_vault_returns_collateral_and_preserves_other_markets() {
    let f = Fixture::new();
    let c = f.client();
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    let other = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    c.deposit(&f.admin, &other, &1000);
    c.deposit(&f.admin, &id, &10);
    f.refresh(NOW, PAR);
    c.open(&f.alice, &id, &false, &200, &10_000);
    assert_eq!(
        c.try_withdraw(&f.admin, &id, &11),
        Err(Ok(Error::InvalidAmount.into()))
    );
    c.withdraw(&f.admin, &id, &10);
    assert_eq!(f.balance(&c.address), 1200);
    assert_eq!(f.refresh(NOW + 300, PAR - 80 * BP), State::Normal);
    assert_eq!(c.close(&f.alice, &id, &0), 200);
    assert_eq!(f.balance(&f.alice), 1_000_000_000);
    assert_eq!(c.position(&id, &f.alice), None);
    assert_eq!(c.market(&id).vault, 0);
    assert_eq!(c.market(&other).vault, 1000);
    assert_eq!(f.balance(&c.address), 1000);
    assert_eq!(
        c.try_close(&f.alice, &id, &0),
        Err(Ok(Error::NoPosition.into()))
    );
}

#[test]
fn minimum_payout_keeps_position_open_until_vault_top_up() {
    let f = Fixture::new();
    let c = f.client();
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    c.deposit(&f.admin, &id, &1000);
    c.open(&f.alice, &id, &true, &250, &10_000);
    let position = c.position(&id, &f.alice);
    assert_eq!(f.refresh(NOW + 300, PAR + 50 * BP), State::Normal);
    c.withdraw(&f.admin, &id, &1000);
    assert_eq!(
        c.try_close(&f.alice, &id, &300),
        Err(Ok(Error::PayoutBelowMinimum.into()))
    );
    assert_eq!(c.position(&id, &f.alice), position);
    assert_eq!(f.balance(&c.address), 250);
    assert_eq!(c.market(&id).vault, 0);
    c.deposit(&f.admin, &id, &50);
    assert_eq!(c.close(&f.alice, &id, &300), 300);
    assert_eq!(c.position(&id, &f.alice), None);
    assert_eq!(f.balance(&c.address), 0);
    assert_eq!(f.balance(&f.alice), 1_000_000_050);
}

#[test]
fn short_vault_pays_remaining_profit_to_second_trader() {
    let f = Fixture::new();
    let c = f.client();
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    c.deposit(&f.admin, &id, &100);
    for user in [&f.alice, &f.bob] {
        c.open(user, &id, &true, &250, &10_000);
    }
    assert_eq!(f.refresh(NOW + 300, PAR + 80 * BP), State::Normal);
    assert_eq!(c.close(&f.alice, &id, &0), 330);
    assert_eq!(c.market(&id).vault, 20);
    assert_eq!(
        c.try_close(&f.bob, &id, &271),
        Err(Ok(Error::PayoutBelowMinimum.into()))
    );
    assert_eq!(c.close(&f.bob, &id, &270), 270);
    let event = ProfitShortfall {
        id,
        user: f.bob.clone(),
        unpaid: I256::from_i128(&f.env, 60),
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&c.address).events(),
        &[event.to_xdr(&f.env, &c.address)]
    );
    assert_eq!(c.position(&id, &f.bob), None);
    assert_eq!(c.market(&id).vault, 0);
    assert_eq!(f.balance(&c.address), 0);
    assert_eq!(f.balance(&f.bob), 1_000_000_020);
}

#[test]
fn profit_larger_than_i128_still_releases_collateral() {
    let f = Fixture::new();
    let c = f.client();
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Sep40Only));
    f.quote(1, NOW);
    c.open(&f.alice, &id, &true, &250, &10_000);
    f.quote(i128::MAX, NOW);
    assert_eq!(c.close(&f.alice, &id, &0), 250);
    assert_eq!(f.balance(&c.address), 0);
}

#[test]
fn withdrawal_preserves_open_collateral_across_markets() {
    let f = Fixture::new();
    let c = f.client();
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    let other = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    c.deposit(&f.admin, &id, &100);
    c.open(&f.alice, &other, &true, &250, &10_000);
    // Simulate a token balance reduction outside the LP accounting.
    token::Client::new(&f.env, &f.token).transfer(&c.address, &f.bob, &1);
    assert_eq!(
        c.try_withdraw(&f.admin, &id, &100),
        Err(Ok(Error::InvalidAmount.into()))
    );
    c.withdraw(&f.admin, &id, &99);
    assert_eq!(f.balance(&c.address), 250);
    c.open(&f.bob, &id, &true, &250, &10_000);
    f.refresh(NOW + 300, PAR + BP);
    assert_eq!(c.close(&f.bob, &id, &0), 250);
    assert_eq!(c.close(&f.alice, &other, &0), 250);
}

#[test]
fn guarded_open_and_close_refresh_live_normal_prices() {
    let f = Fixture::new();
    let c = f.client();
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    c.deposit(&f.admin, &id, &1000);
    f.env.ledger().set_timestamp(NOW + 3000);
    f.quote(PAR + 90 * BP, NOW + 3000);
    assert_eq!(f.guard().status(&asset()).price, PAR);
    c.open(&f.alice, &id, &true, &250, &10_000);
    assert_eq!(c.position(&id, &f.alice).unwrap().entry, PAR + 90 * BP);
    assert_eq!(f.guard().status(&asset()).timestamp, NOW + 3000);
    // Even a stored NORMAL from the same bucket can be stale.
    f.quote(PAR, NOW + 3000);
    assert_eq!(c.close(&f.alice, &id, &0), 161);
    assert_eq!(c.market(&id).vault, 1089);
}

#[test]
fn stale_normal_cannot_liquidate_during_live_halt() {
    let f = Fixture::new();
    let c = f.client();
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    c.open(&f.alice, &id, &false, &200, &10_000);
    assert_eq!(f.refresh(NOW + 300, PAR + 80 * BP), State::Normal);
    f.env.ledger().set_timestamp(NOW + 300 + 7200);
    assert_eq!(f.guard().status(&asset()).state, State::Normal);
    assert_eq!(f.guard().evaluate(&asset()).state, State::Halt);
    f.paused(&c, id);
    assert_eq!(f.guard().status(&asset()).state, State::Halt);
    assert!(c.position(&id, &f.alice).is_some());
    assert_eq!(f.balance(&f.bob), 1_000_000_000);
}

#[test]
fn rejects_bad_margin_leverage_duplicate_and_missing_price() {
    let f = Fixture::new();
    let c = f.client();
    let mut spec = f.spec(OracleKind::Guard);
    spec.maintenance_margin_bps = 0;
    assert_eq!(
        c.try_create_market(&f.admin, &spec),
        Err(Ok(Error::InvalidSpec.into()))
    );
    let mut missing = f.spec(OracleKind::Guard);
    missing.asset = Asset::Other(symbol_short!("UNKNOWN"));
    let unpriced = c.create_market(&f.admin, &missing);
    assert_eq!(
        c.try_open(&f.alice, &unpriced, &true, &1, &1),
        Err(Ok(Error::MissingPrice.into()))
    );
    let id = c.create_market(&f.admin, &f.spec(OracleKind::Guard));
    for (collateral, size) in [(0, 1), (1, 0), (-1, 1), (200, 10_001), (1, i128::MAX)] {
        assert_eq!(
            c.try_open(&f.alice, &id, &true, &collateral, &size),
            Err(Ok(Error::InvalidAmount.into()))
        );
    }
    c.open(&f.alice, &id, &true, &200, &10_000);
    assert_eq!(
        c.try_open(&f.alice, &id, &true, &200, &10_000),
        Err(Ok(Error::PositionExists.into()))
    );
    assert_eq!(f.balance(&c.address), 200);
}

#[test]
fn writes_require_admin_user_or_keeper() {
    let f = Fixture::new();
    let c = f.client();
    let spec = f.spec(OracleKind::Guard);
    assert_eq!(
        c.try_create_market(&f.alice, &spec),
        Err(Ok(Error::NotAdmin.into()))
    );
    f.env.set_auths(&[]);
    assert!(c.try_create_market(&f.admin, &spec).is_err());
    f.env.mock_all_auths();
    let id = c.create_market(&f.admin, &spec);
    f.refresh(NOW, PAR);
    f.env.set_auths(&[]);
    assert!(c.try_deposit(&f.admin, &id, &10).is_err());
    assert!(c.try_open(&f.alice, &id, &false, &200, &10_000).is_err());
    f.env.mock_all_auths();
    c.deposit(&f.admin, &id, &10);
    assert_eq!(
        c.try_withdraw(&f.alice, &id, &10),
        Err(Ok(Error::NotAdmin.into()))
    );
    f.env.set_auths(&[]);
    assert!(c.try_withdraw(&f.admin, &id, &10).is_err());
    f.env.mock_all_auths();
    c.open(&f.alice, &id, &false, &200, &10_000);
    assert_eq!(f.env.auths()[0].0, f.alice);
    f.refresh(NOW + 300, PAR + 80 * BP);
    f.env.set_auths(&[]);
    assert!(c.try_close(&f.alice, &id, &0).is_err());
    assert!(c.try_liquidate(&f.bob, &id, &f.alice).is_err());
    f.env.mock_all_auths();
    c.liquidate(&f.bob, &id, &f.alice);
    assert_eq!(f.env.auths()[0].0, f.bob);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn constructor_requires_admin_auth() {
    let f = Fixture::new();
    let hash = f.env.upload(PerpLite);
    f.env.set_auths(&[]);
    f.env.as_contract(&f.feed, || {
        f.env
            .deployer()
            .with_current_contract([0; 32])
            .deploy_contract(soroban_sdk::ContractExecutable::Wasm(hash), (&f.admin,));
    });
}
