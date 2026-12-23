extern crate std;

use super::*;
use ::guard::{self as oracle_guard, Guard, GuardClient as RealGuard, State as GuardState, SCALE};
use mocks::{MockOracle, MockOracleClient};
use soroban_sdk::{
    symbol_short,
    testutils::{
        Address as _, EnvTestConfig, Events, IssuerFlags, Ledger, MockAuth, MockAuthInvoke,
    },
    token::StellarAssetClient,
    vec, IntoVal,
};

const NOW: u64 = 100_000;
const START: i128 = 10_000;

struct Fixture {
    env: Env,
    contract: Address,
    admin: Address,
    cfg: Config,
    oracle: Address,
    asset: Asset,
    guard_asset: oracle_guard::Asset,
    challenger: Address,
    disputer: Address,
    salt: BytesN<32>,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(NOW);
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let contract = env.register(Challenge, (&admin,));
        assert_eq!(env.auths()[0].0, admin);
        let guard = env.register(Guard, (&admin, &Address::generate(&env), &600u64));
        let oracle = env.register(MockOracle, ());
        let symbol = symbol_short!("RWA");
        let guard_asset = oracle_guard::Asset::Other(symbol.clone());
        let asset = Asset::Other(symbol);
        let bond_token = env.register_stellar_asset_contract_v2(admin.clone());
        bond_token.issuer().set_flag(IssuerFlags::RevocableFlag);
        let cfg = Config {
            guard,
            bond_token: bond_token.address(),
            base_bond: 101,
            escalation_bps: 10_000,
            escalation_window_secs: 200,
            reward: 20,
            reveal_min_ledgers: 2,
            reveal_max_secs: 30,
            dispute_window_secs: 60,
            resolve_timeout_secs: 180,
            max_caution_secs: 90,
            arbiter: Address::generate(&env),
        };
        let challenger = Address::generate(&env);
        let disputer = Address::generate(&env);
        let sac = StellarAssetClient::new(&env, &cfg.bond_token);
        for who in [&admin, &challenger, &disputer] {
            sac.mint(who, &START);
        }
        let salt = BytesN::from_array(&env, &[7; 32]);
        let f = Self {
            env,
            contract,
            admin,
            cfg,
            oracle,
            asset,
            guard_asset,
            challenger,
            disputer,
            salt,
        };
        f.configure_guard();
        f.client().init(&f.cfg);
        assert_eq!(f.env.auths()[0].0, f.admin);
        f
    }

    fn set_registration(&self, challenge_contract: Option<Address>) {
        use oracle_guard::{
            AssetConfig, Feed, NavConfig, Quote, Schedule, Sep40, Source, Thresholds,
        };
        let g = RealGuard::new(&self.env, &self.cfg.guard);
        let a = &self.guard_asset;
        g.set_asset(
            a,
            &AssetConfig {
                sources: vec![
                    &self.env,
                    Feed {
                        source: Source::Sep40(Sep40 {
                            contract: self.oracle.clone(),
                            asset: a.clone(),
                        }),
                        max_age_secs: 3600,
                    },
                ],
                fx: Vec::new(&self.env),
                token: None,
                watch_holders: Vec::new(&self.env),
                nav: Some(NavConfig {
                    publishers: vec![&self.env, self.admin.clone()],
                    nav_quorum: 1,
                    max_age_secs: 3600,
                    quote: Quote::Usd,
                    expected_daily_accrual_bps: 0,
                    jump_tolerance_bps: 0,
                    nav_agree_bps: 0,
                }),
                thresholds: Thresholds {
                    max_fallback_age_secs: 3600,
                    min_sources: 1,
                    max_dispersion_bps: 50,
                    nav_dev_caution_bps: 100,
                    nav_dev_halt_bps: 500,
                    snapshot_max_age_secs: 3600,
                    min_volume_24h_usd: 1,
                    min_trades_24h: 1,
                    closed_move_bps: 40,
                },
                schedule: Schedule {
                    always_open: true,
                    weekday_mask: 0,
                    open_minute: 0,
                    close_minute: 0,
                },
                attesters: vec![&self.env, self.admin.clone()],
                min_attesters: 1,
                issuer: self.admin.clone(),
                challenge_contract,
            },
        );
    }

    fn configure_guard(&self) {
        let g = RealGuard::new(&self.env, &self.cfg.guard);
        let a = &self.guard_asset;
        self.set_registration(Some(self.contract.clone()));
        self.price(100);
        g.publish_nav(a, &self.admin, &(100 * SCALE), &NOW);
        g.post_snapshot(
            a,
            &self.admin,
            &oracle_guard::MarketSnapshot {
                volume_24h_usd: SCALE,
                trades_24h: 1,
                unique_traders_24h: 1,
                depth_usd: SCALE,
                ts: NOW,
            },
        );
        assert_eq!(self.state(), GuardState::Normal);
    }

    fn price(&self, units: i128) {
        MockOracleClient::new(&self.env, &self.oracle).set_sep(
            &mocks::Asset::Other(symbol_short!("RWA")),
            &mocks::PriceData {
                price: units * SCALE,
                timestamp: NOW,
            },
            &14,
        );
    }

    fn state(&self) -> GuardState {
        RealGuard::new(&self.env, &self.cfg.guard)
            .status(&self.guard_asset)
            .state
    }

    fn assert_cleared(&self) {
        let g = RealGuard::new(&self.env, &self.cfg.guard);
        assert_eq!(
            g.status(&self.guard_asset).reasons & oracle_guard::CHALLENGED,
            0
        );
        g.refresh(&self.guard_asset);
        assert_eq!(self.state(), GuardState::Normal);
    }

    fn client(&self) -> ChallengeClient<'_> {
        ChallengeClient::new(&self.env, &self.contract)
    }

    fn evidence(&self, kind: &str) -> Claim {
        Claim::Evidence(Evidence {
            kind: Symbol::new(&self.env, kind),
            evidence_hash: BytesN::from_array(&self.env, &[3; 32]),
            uri: String::from_str(&self.env, "ipfs://test"),
        })
    }

    fn commit(&self, claim: &Claim) -> u64 {
        let c = self.client();
        let hash = c.commitment_of(&self.asset, claim, &self.salt, &self.challenger);
        c.commit(&self.challenger, &self.asset, &hash)
    }

    fn advance(&self, secs: u64) {
        let ledger = self.env.ledger();
        ledger.set_sequence_number(ledger.sequence() + self.cfg.reveal_min_ledgers);
        ledger.set_timestamp(ledger.timestamp() + secs);
    }

    fn reveal(&self, claim: &Claim) -> u64 {
        let id = self.commit(claim);
        self.advance(5);
        self.client().reveal(&id, claim, &self.salt);
        id
    }

    fn assert_flag_failure(&self, id: u64, active: bool) {
        use soroban_sdk::events::Event;
        let failure = events::FlagFailed {
            id,
            asset: self.asset.clone(),
            active,
        };
        assert!(self
            .env
            .events()
            .all()
            .filter_by_contract(&self.contract)
            .events()
            .contains(&Event::to_xdr(&failure, &self.env, &self.contract)));
    }

    fn balances(&self, challenger: i128, disputer: i128, pool: i128, locked: i128) {
        let token = token::Client::new(&self.env, &self.cfg.bond_token);
        let c = self.client();
        let credit = c.claimable(&self.challenger) + c.claimable(&self.disputer);
        assert_eq!(token.balance(&self.contract), pool + locked + credit);
        for who in [&self.challenger, &self.disputer] {
            if c.claimable(who) > 0 {
                c.mock_all_auths().withdraw(who);
                assert_eq!(c.claimable(who), 0);
            }
        }
        assert_eq!(token.balance(&self.challenger), START + challenger);
        assert_eq!(token.balance(&self.disputer), START + disputer);
        assert_eq!(self.client().pool(), pool);
        assert_eq!(token.balance(&self.contract), pool + locked);
    }
}

#[test]
fn stricter_live_state_refreshes_and_credits_distinct_rounds() {
    let f = Fixture::new();
    let c = f.client();
    c.fund(&f.admin, &80);
    // The first refresh rolls into a new bucket, so the next correction is distinct.
    f.advance(198);
    for (price, expected) in [(102, GuardState::Caution), (106, GuardState::Halt)] {
        f.price(price);
        let id = f.reveal(&Claim::LiveStateMismatch);
        assert_eq!(c.get(&id).phase, Phase::Accepted);
        assert_eq!(f.state(), expected);
        assert!(c.try_finalize(&id).is_err());
    }
    f.balances(40, 0, 40, 0);
    f.price(100);
    let id = f.reveal(&Claim::LiveStateMismatch);
    assert_eq!(c.get(&id).phase, Phase::Rejected);
    assert_eq!(f.state(), GuardState::Halt);
    f.balances(-364, 0, 444, 0);
}

#[test]
fn equal_state_slashes_once() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.reveal(&Claim::LiveStateMismatch);
    assert_eq!(c.get(&id).phase, Phase::Rejected);
    assert!(c
        .try_reveal(&id, &Claim::LiveStateMismatch, &f.salt)
        .is_err());
    assert!(c.try_expire(&id).is_err());
    f.balances(-101, 0, 101, 0);
}

#[test]
fn evidence_kinds_finalize_only_after_window() {
    for kind in [
        "ThinMarket",
        "FalseSnapshot",
        "WashTrading",
        "NavMisreport",
        "KeyCompromise",
    ] {
        let f = Fixture::new();
        let c = f.client();
        c.fund(&f.admin, &50);
        let claim = f.evidence(kind);
        let id = f.reveal(&claim);
        assert_eq!(c.get(&id).claim, Disclosure::Revealed(claim));
        assert_eq!(c.open_count(&f.asset), 1);
        assert_eq!(f.state(), GuardState::Caution);
        f.balances(-101, 0, 50, 101);
        f.advance(59);
        assert_eq!(c.try_finalize(&id), Err(Ok(Error::TooEarly.into())));
        assert!(c.try_resolve(&id, &true).is_err());
        f.advance(1);
        assert_eq!(
            c.try_dispute(&id, &f.disputer),
            Err(Ok(Error::TooLate.into()))
        );
        f.env.set_auths(&[]);
        c.finalize(&id);
        assert_eq!(c.get(&id).phase, Phase::Accepted);
        assert_eq!(c.open_count(&f.asset), 0);
        f.assert_cleared();
        assert!(c.try_finalize(&id).is_err());
        f.balances(20, 0, 30, 0);
    }
}

#[test]
fn invalid_evidence_kind_cannot_raise_caution() {
    let f = Fixture::new();
    let claim = f.evidence("Unknown");
    let id = f.commit(&claim);
    f.advance(5);
    assert_eq!(
        f.client().try_reveal(&id, &claim, &f.salt),
        Err(Ok(Error::InvalidKind.into()))
    );
    assert_eq!(f.state(), GuardState::Normal);
    assert_eq!(f.client().get(&id).phase, Phase::Committed);
}

#[test]
fn arbiter_awards_both_ways_and_pool_keeps_odd_unit() {
    for wins in [true, false] {
        let f = Fixture::new();
        let c = f.client();
        c.fund(&f.admin, &100);
        let id = f.reveal(&f.evidence("ThinMarket"));
        f.advance(59);
        c.dispute(&id, &f.disputer);
        assert_eq!(f.env.auths()[0].0, f.disputer);
        f.balances(-101, -101, 100, 202);
        assert!(c.try_dispute(&id, &f.admin).is_err());
        f.advance(1);
        assert!(c.try_finalize(&id).is_err());
        c.resolve(&id, &wins);
        assert_eq!(f.env.auths()[0].0, f.cfg.arbiter);
        assert!(c.try_resolve(&id, &!wins).is_err());
        if wins {
            assert_eq!(c.get(&id).phase, Phase::Accepted);
            f.balances(70, -101, 131, 0);
        } else {
            assert_eq!(c.get(&id).phase, Phase::Rejected);
            f.balances(-101, 50, 151, 0);
        }
        f.assert_cleared();
    }
}

#[test]
fn short_pool_emits_and_never_spends_another_bond() {
    use soroban_sdk::events::Event;
    let f = Fixture::new();
    let c = f.client();
    c.fund(&f.admin, &7);
    let id = f.reveal(&f.evidence("WashTrading"));
    f.commit(&Claim::LiveStateMismatch);
    f.advance(60);
    c.finalize(&id);
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.contract),
        [
            Event::to_xdr(
                &events::PoolShort {
                    id,
                    requested: 20,
                    paid: 7
                },
                &f.env,
                &f.contract
            ),
            Event::to_xdr(
                &events::Finalize {
                    id,
                    challenger_wins: true,
                    reward: 7
                },
                &f.env,
                &f.contract
            )
        ]
    );
    f.balances(-195, 0, 0, 202);
}

#[test]
fn stolen_reveal_and_copied_hash_fail() {
    let f = Fixture::new();
    let c = f.client();
    let claim = f.evidence("FalseSnapshot");
    let hash = c.commitment_of(&f.asset, &claim, &f.salt, &f.challenger);
    let mut preimage = f.guard_asset.clone().to_xdr(&f.env);
    preimage.append(&claim.clone().to_xdr(&f.env));
    preimage.append(&f.salt.clone().into());
    preimage.append(&f.challenger.clone().to_xdr(&f.env));
    assert_eq!(hash, f.env.crypto().sha256(&preimage).to_bytes());
    let id = c.commit(&f.challenger, &f.asset, &hash);
    let copy = c.commit(&f.disputer, &f.asset, &hash);
    f.advance(5);
    let args = (id, claim.clone(), f.salt.clone()).into_val(&f.env);
    assert!(c
        .mock_auths(&[MockAuth {
            address: &f.disputer,
            invoke: &MockAuthInvoke {
                contract: &f.contract,
                fn_name: "reveal",
                args,
                sub_invokes: &[],
            },
        }])
        .try_reveal(&id, &claim, &f.salt)
        .is_err());
    f.env.mock_all_auths();
    assert_eq!(
        c.try_reveal(&copy, &claim, &f.salt),
        Err(Ok(Error::BadCommitment.into()))
    );
    assert_eq!(
        c.try_reveal(&id, &claim, &BytesN::from_array(&f.env, &[0; 32])),
        Err(Ok(Error::BadCommitment.into()))
    );
    assert_eq!(
        c.try_reveal(&id, &Claim::LiveStateMismatch, &f.salt),
        Err(Ok(Error::BadCommitment.into()))
    );
    c.reveal(&id, &claim, &f.salt);
    assert_eq!(f.env.auths()[0].0, f.challenger);
    assert_eq!(c.open_count(&f.asset), 1);
}

#[test]
fn ledger_delay_and_reveal_deadline_then_permissionless_expiry() {
    let f = Fixture::new();
    let c = f.client();
    let claim = f.evidence("ThinMarket");
    let first = f.commit(&claim);
    let late = f.commit(&claim);
    let ledger = f.env.ledger();
    ledger.set_sequence_number(ledger.sequence() + 1);
    assert_eq!(
        c.try_reveal(&first, &claim, &f.salt),
        Err(Ok(Error::TooEarly.into()))
    );
    ledger.set_sequence_number(ledger.sequence() + 1);
    ledger.set_timestamp(NOW + 30);
    assert_eq!(c.try_expire(&first), Err(Ok(Error::TooEarly.into())));
    c.reveal(&first, &claim, &f.salt);
    f.advance(1);
    assert_eq!(
        c.try_reveal(&late, &claim, &f.salt),
        Err(Ok(Error::TooLate.into()))
    );
    f.env.set_auths(&[]);
    c.expire(&late);
    assert_eq!(c.get(&late).phase, Phase::Expired);
    assert!(c.try_expire(&late).is_err());
    assert!(c.try_expire(&first).is_err());
    f.balances(-303, 0, 202, 101);
}

#[test]
fn bond_doubles_per_asset_then_resets_for_closed_challenges() {
    let f = Fixture::new();
    let c = f.client();
    for expected in [101, 202, 404] {
        assert_eq!(c.required_bond(&f.asset), expected);
        let id = f.reveal(&Claim::LiveStateMismatch);
        assert_eq!(c.get(&id).bond, expected);
    }
    f.balances(-707, 0, 707, 0);
    assert_eq!(c.required_bond(&f.asset), 808);
    assert_eq!(c.required_bond(&Asset::Other(symbol_short!("B"))), 101);
    f.advance(185);
    assert_eq!(c.required_bond(&f.asset), 404);
    f.advance(10);
    assert_eq!(c.required_bond(&f.asset), 101);
}

#[test]
fn only_the_last_open_challenge_clears_the_guard() {
    let f = Fixture::new();
    let c = f.client();
    let first = f.reveal(&f.evidence("NavMisreport"));
    let second = f.reveal(&f.evidence("ThinMarket"));
    c.dispute(&second, &f.disputer);
    f.balances(-303, -202, 0, 505);
    assert_eq!(c.open_count(&f.asset), 2);
    f.advance(201);
    assert_eq!(c.required_bond(&f.asset), 404);
    c.finalize(&first);
    assert_eq!(c.open_count(&f.asset), 1);
    assert_eq!(f.state(), GuardState::Caution);
    c.resolve(&second, &false);
    assert_eq!(c.open_count(&f.asset), 0);
    f.assert_cleared();
    assert_eq!(c.required_bond(&f.asset), 101);
    f.balances(-202, 101, 101, 0);
}

#[test]
fn expiring_caution_does_not_settle_or_clear_a_newer_flag() {
    let f = Fixture::new();
    let c = f.client();
    let old = f.reveal(&f.evidence("ThinMarket"));
    c.dispute(&old, &f.disputer);
    f.advance(89);
    assert_eq!(c.try_expire_caution(&old), Err(Ok(Error::TooEarly.into())));
    f.advance(1);
    f.env.set_auths(&[]);
    c.expire_caution(&old);
    f.assert_cleared();
    assert_eq!(c.open_count(&f.asset), 1);
    assert_eq!(c.get(&old).phase, Phase::Disputed);
    f.balances(-101, -101, 0, 202);
    f.env.mock_all_auths();
    let new = f.reveal(&f.evidence("WashTrading"));
    assert!(c.try_expire_caution(&old).is_err());
    c.resolve(&old, &false);
    assert_eq!(f.state(), GuardState::Caution);
    f.advance(90);
    c.expire_caution(&new);
    f.assert_cleared();
    c.finalize(&new);
    assert_eq!(c.open_count(&f.asset), 0);
    f.balances(-81, 50, 31, 0);
}

#[test]
fn every_restricted_write_requires_its_signer() {
    let f = Fixture::new();
    let fresh = f.env.register(Challenge, (&f.admin,));
    let c = f.client();
    let claim = f.evidence("WashTrading");
    f.env.set_auths(&[]);
    assert!(ChallengeClient::new(&f.env, &fresh)
        .try_init(&f.cfg)
        .is_err());
    assert!(c.try_fund(&f.admin, &10).is_err());
    assert!(c.try_commit(&f.challenger, &f.asset, &f.salt).is_err());
    f.env.mock_all_auths();
    c.fund(&f.admin, &10);
    assert_eq!(f.env.auths()[0].0, f.admin);
    let id = f.commit(&claim);
    assert_eq!(f.env.auths()[0].0, f.challenger);
    f.advance(5);
    f.env.set_auths(&[]);
    assert!(c.try_reveal(&id, &claim, &f.salt).is_err());
    f.env.mock_all_auths();
    c.reveal(&id, &claim, &f.salt);
    f.env.set_auths(&[]);
    assert!(c.try_dispute(&id, &f.disputer).is_err());
    f.env.mock_all_auths();
    c.dispute(&id, &f.disputer);
    f.env.set_auths(&[]);
    assert!(c.try_resolve(&id, &true).is_err());
    assert_eq!(c.get(&id).phase, Phase::Disputed);
    f.balances(-101, -101, 10, 202);
}

#[test]
fn initialization_and_failed_transfers_are_atomic() {
    let f = Fixture::new();
    let c = f.client();
    let fresh = f.env.register(Challenge, (&f.admin,));
    let mut bad = f.cfg.clone();
    bad.reveal_min_ledgers = 0;
    let uninitialized = ChallengeClient::new(&f.env, &fresh);
    assert_eq!(
        uninitialized.try_init(&bad),
        Err(Ok(Error::InvalidConfig.into()))
    );
    uninitialized.init(&f.cfg);
    assert_eq!(
        c.try_init(&f.cfg),
        Err(Ok(Error::AlreadyInitialized.into()))
    );
    assert_eq!(
        c.try_fund(&f.admin, &0),
        Err(Ok(Error::InvalidAmount.into()))
    );
    let empty = Address::generate(&f.env);
    assert!(c.try_fund(&empty, &100).is_err());
    assert!(c.try_commit(&empty, &f.asset, &f.salt).is_err());
    assert_eq!(c.required_bond(&f.asset), 101);
    let id = f.reveal(&f.evidence("ThinMarket"));
    assert!(c.try_dispute(&id, &empty).is_err());
    assert_eq!(c.get(&id).phase, Phase::Open);
    f.balances(-101, 0, 0, 101);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn constructor_requires_admin_auth() {
    let f = Fixture::new();
    let hash = f.env.upload(Challenge);
    f.env.set_auths(&[]);
    f.env.as_contract(&f.oracle, || {
        f.env
            .deployer()
            .with_current_contract([0; 32])
            .deploy_contract(soroban_sdk::ContractExecutable::Wasm(hash), (&f.admin,));
    });
}

#[test]
fn expiring_one_of_two_active_flags_preserves_caution() {
    let f = Fixture::new();
    let c = f.client();
    let old = f.reveal(&f.evidence("ThinMarket"));
    f.advance(80);
    let new = f.reveal(&f.evidence("FalseSnapshot"));
    f.advance(5);
    f.env.set_auths(&[]);
    c.expire_caution(&old);
    assert!(!c.get(&old).caution);
    assert!(c.get(&new).caution);
    assert_eq!(c.open_count(&f.asset), 2);
    assert_eq!(f.state(), GuardState::Caution);
    f.advance(55);
    c.finalize(&new);
    f.assert_cleared();
    c.finalize(&old);
    f.balances(0, 0, 0, 0);
}

#[test]
fn checked_commit_rejects_a_refresh_before_taking_the_bond() {
    let f = Fixture::new();
    let c = f.client();
    let g = RealGuard::new(&f.env, &f.cfg.guard);
    let hash = c.commitment_of(&f.asset, &Claim::LiveStateMismatch, &f.salt, &f.challenger);
    let stale = |round| {
        assert_eq!(
            c.try_commit_checked(&f.challenger, &f.asset, &hash, &round, &State::Normal),
            Err(Ok(Error::RoundChanged.into()))
        );
        assert_eq!(c.required_bond(&f.asset), f.cfg.base_bond);
        f.balances(0, 0, 0, 0);
    };
    let old = g.status(&f.guard_asset);
    f.advance(300);
    let new = g.refresh(&f.guard_asset);
    stale(old.timestamp);
    // A refresh can also replace a round without changing its timestamp.
    f.price(102);
    assert_eq!(g.refresh(&f.guard_asset).timestamp, new.timestamp);
    stale(new.timestamp);
    f.price(106);
    let id = c.commit_checked(
        &f.challenger,
        &f.asset,
        &hash,
        &new.timestamp,
        &State::Caution,
    );
    f.advance(5);
    c.reveal(&id, &Claim::LiveStateMismatch, &f.salt);
    assert_eq!(c.get(&id).phase, Phase::Accepted);
    f.balances(0, 0, 0, 0);
}

#[test]
fn third_party_refresh_refunds_true_mismatch() {
    let f = Fixture::new();
    let c = f.client();
    c.fund(&f.admin, &100);
    f.price(102);
    let id = f.commit(&Claim::LiveStateMismatch);
    let record = c.get(&id);
    assert!(matches!(record.stored_at_commit, State::Normal));
    assert_eq!(record.round_at_commit, NOW - NOW % 300);
    f.advance(5);
    f.env.set_auths(&[]);
    RealGuard::new(&f.env, &f.cfg.guard).refresh(&f.guard_asset);
    f.env.mock_all_auths();
    c.reveal(&id, &Claim::LiveStateMismatch, &f.salt);
    assert_eq!(c.get(&id).phase, Phase::Refunded);
    f.balances(0, 0, 100, 0);
}

#[test]
fn evidence_refresh_refunds_true_mismatch() {
    let f = Fixture::new();
    let c = f.client();
    let claim = f.evidence("ThinMarket");
    let other = f.commit(&claim);
    f.price(102);
    let id = f.commit(&Claim::LiveStateMismatch);
    f.advance(5);
    c.reveal(&other, &claim, &f.salt);
    c.reveal(&id, &Claim::LiveStateMismatch, &f.salt);
    f.balances(-101, 0, 0, 101);
}

#[test]
fn second_watcher_recovers_escalated_bond() {
    let f = Fixture::new();
    let c = f.client();
    c.fund(&f.admin, &100);
    f.price(102);
    let claim = Claim::LiveStateMismatch;
    let first = f.commit(&claim);
    let hash = c.commitment_of(&f.asset, &claim, &f.salt, &f.disputer);
    let second = c.commit(&f.disputer, &f.asset, &hash);
    f.advance(5);
    c.reveal(&first, &claim, &f.salt);
    c.reveal(&second, &claim, &f.salt);
    assert_eq!(c.get(&second).bond, 202);
    f.balances(20, 0, 80, 0);
}

#[test]
fn refunded_mismatches_do_not_escalate_the_next_bond() {
    let f = Fixture::new();
    let c = f.client();
    for _ in 0..3 {
        f.price(102);
        let id = f.commit(&Claim::LiveStateMismatch);
        assert_eq!(c.required_bond(&f.asset), 202);
        f.advance(5);
        f.price(100);
        c.reveal(&id, &Claim::LiveStateMismatch, &f.salt);
        assert_eq!(c.get(&id).phase, Phase::Refunded);
        assert_eq!(c.required_bond(&f.asset), 101);
    }
    f.balances(0, 0, 0, 0);
}

#[test]
fn recovered_live_price_refunds_true_mismatch() {
    let f = Fixture::new();
    f.price(102);
    let id = f.commit(&Claim::LiveStateMismatch);
    f.advance(5);
    f.price(100);
    f.client().reveal(&id, &Claim::LiveStateMismatch, &f.salt);
    f.balances(0, 0, 0, 0);
}

#[test]
fn unknown_asset_rejected_before_bond() {
    let f = Fixture::new();
    let unknown = Asset::Other(symbol_short!("UNKNOWN"));
    assert!(f
        .client()
        .try_commit(&f.challenger, &unknown, &f.salt)
        .is_err());
    f.balances(0, 0, 0, 0);
}

#[test]
fn first_evidence_reveal_keeps_reward_when_copier_finalizes_first() {
    let f = Fixture::new();
    let c = f.client();
    c.fund(&f.admin, &100);
    let claim = f.evidence("ThinMarket");
    let first = f.reveal(&claim);
    let hash = c.commitment_of(&f.asset, &claim, &f.salt, &f.disputer);
    let copy = c.commit(&f.disputer, &f.asset, &hash);
    f.advance(5);
    c.reveal(&copy, &claim, &f.salt);
    f.advance(60);
    c.finalize(&copy);
    assert_eq!(c.pool(), 100);
    assert_eq!(c.claimable(&f.disputer), c.get(&copy).bond);
    c.finalize(&first);
    f.balances(20, 0, 80, 0);
}

#[test]
fn evidence_hash_rewarded_once_across_accounts() {
    let f = Fixture::new();
    let c = f.client();
    c.fund(&f.admin, &100);
    let first = f.reveal(&f.evidence("ThinMarket"));
    let copy = f.evidence("WashTrading");
    let hash = c.commitment_of(&f.asset, &copy, &f.salt, &f.disputer);
    let second = c.commit(&f.disputer, &f.asset, &hash);
    f.advance(5);
    c.reveal(&second, &copy, &f.salt);
    f.advance(60);
    c.finalize(&first);
    c.finalize(&second);
    assert_eq!(c.pool(), 80);
    f.balances(20, 0, 80, 0);
}

#[test]
fn one_reward_per_corrected_round() {
    let f = Fixture::new();
    let c = f.client();
    c.fund(&f.admin, &100);
    for price in [102, 106] {
        f.price(price);
        let id = f.reveal(&Claim::LiveStateMismatch);
        assert_eq!(c.get(&id).phase, Phase::Accepted);
    }
    assert_eq!(c.pool(), 80);
    assert_eq!(f.state(), GuardState::Halt);
    f.balances(20, 0, 80, 0);
}

#[test]
fn frozen_winner_cannot_block_settlement() {
    for disputed in [false, true] {
        let f = Fixture::new();
        let c = f.client();
        c.fund(&f.admin, &100);
        let id = f.reveal(&f.evidence("ThinMarket"));
        if disputed {
            c.dispute(&id, &f.disputer);
        }
        let sac = StellarAssetClient::new(&f.env, &f.cfg.bond_token);
        sac.set_authorized(&f.challenger, &false);
        f.advance(60);
        if disputed {
            c.resolve(&id, &true);
        } else {
            c.finalize(&id);
        }
        assert_eq!(c.open_count(&f.asset), 0);
        f.assert_cleared();
        assert_eq!(c.get(&id).phase, Phase::Accepted);
        let owed = if disputed { 171 } else { 121 };
        assert_eq!(c.claimable(&f.challenger), owed);
        assert!(c.try_withdraw(&f.challenger).is_err());
        assert_eq!(c.claimable(&f.challenger), owed);
        sac.set_authorized(&f.challenger, &true);
        f.env.set_auths(&[]);
        assert!(c.try_withdraw(&f.challenger).is_err());
        f.env.mock_all_auths();
        c.withdraw(&f.challenger);
        assert_eq!(f.env.auths()[0].0, f.challenger);
        assert_eq!(c.claimable(&f.challenger), 0);
        assert_eq!(
            c.try_withdraw(&f.challenger),
            Err(Ok(Error::InvalidAmount.into()))
        );
        if disputed {
            f.balances(70, -101, 131, 0);
        } else {
            f.balances(20, 0, 80, 0);
        }
    }
}

#[test]
fn arbiter_timeout_refunds_both_bonds() {
    let f = Fixture::new();
    let c = f.client();
    c.fund(&f.admin, &100);
    let id = f.reveal(&f.evidence("ThinMarket"));
    c.dispute(&id, &f.disputer);
    f.advance(239);
    assert_eq!(c.try_resolve_timeout(&id), Err(Ok(Error::TooEarly.into())));
    f.advance(1);
    assert_eq!(c.try_resolve(&id, &true), Err(Ok(Error::TooLate.into())));
    f.env.set_auths(&[]);
    c.resolve_timeout(&id);
    assert_eq!(c.get(&id).phase, Phase::Refunded);
    assert!(c.try_resolve_timeout(&id).is_err());
    assert_eq!(c.claimable(&f.challenger), 101);
    assert_eq!(c.claimable(&f.disputer), 101);
    assert_eq!(c.required_bond(&f.asset), 101);
    assert_eq!(c.open_count(&f.asset), 0);
    f.assert_cleared();
    f.balances(0, 0, 100, 0);
}

#[test]
fn unregistered_guard_cannot_block_finalize() {
    let f = Fixture::new();
    let c = f.client();
    let id = f.reveal(&f.evidence("ThinMarket"));
    f.set_registration(None);
    f.advance(60);
    c.finalize(&id);
    f.assert_flag_failure(id, false);
    let g = RealGuard::new(&f.env, &f.cfg.guard);
    let asset = &f.guard_asset;
    assert_eq!(g.refresh(asset).state, GuardState::Caution);
    g.finalize_setup();
    g.clear_challenge(asset);
    assert_eq!(g.refresh(asset).state, GuardState::Caution);
    f.advance(600);
    g.execute(&oracle_guard::Action::ClearChallenge(asset.clone()));
    f.assert_cleared();
    assert_eq!(c.open_count(&f.asset), 0);
    f.balances(0, 0, 0, 0);
}

#[test]
fn unregistered_guard_cannot_block_reveal() {
    let f = Fixture::new();
    f.set_registration(None);
    let id = f.reveal(&f.evidence("ThinMarket"));
    f.assert_flag_failure(id, true);
    assert!(!f.client().get(&id).caution);
    f.advance(60);
    f.client().finalize(&id);
    f.balances(0, 0, 0, 0);
}

#[test]
fn writes_extend_instance_and_persistent_ttl() {
    use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
    let f = Fixture::new();
    let check = |keys: &[Key]| {
        f.env.as_contract(&f.contract, || {
            for key in keys {
                assert_eq!(f.env.storage().persistent().get_ttl(key), 1_036_800);
            }
        });
    };
    f.env.as_contract(&f.contract, || {
        assert_eq!(f.env.storage().instance().get_ttl(), 1_036_800);
    });
    f.price(102);
    let id = f.commit(&Claim::LiveStateMismatch);
    check(&[Key::Record(id), Key::Activity(f.asset.clone())]);
    f.advance(5);
    f.client().reveal(&id, &Claim::LiveStateMismatch, &f.salt);
    check(&[
        Key::Claimable(f.challenger.clone()),
        Key::RoundReward(f.asset.clone(), NOW - NOW % 300),
    ]);
    let id = f.reveal(&f.evidence("ThinMarket"));
    let queue = || Key::EvidenceQueue(f.asset.clone(), BytesN::from_array(&f.env, &[3; 32]));
    check(&[queue()]);
    f.advance(60);
    f.client().finalize(&id);
    f.env.as_contract(&f.contract, || {
        assert!(!f.env.storage().persistent().has(&queue()));
    });
    check(&[Key::EvidenceReward(
        f.asset.clone(),
        BytesN::from_array(&f.env, &[3; 32]),
    )]);
}

#[test]
fn init_rejects_impractical_windows() {
    let f = Fixture::new();
    let fresh = f.env.register(Challenge, (&f.admin,));
    let c = ChallengeClient::new(&f.env, &fresh);
    let mut bad = f.cfg.clone();
    bad.reveal_min_ledgers = 10;
    assert_eq!(c.try_init(&bad), Err(Ok(Error::InvalidConfig.into())));
    bad.reveal_max_secs = 99;
    assert_eq!(c.try_init(&bad), Err(Ok(Error::InvalidConfig.into())));
    bad.reveal_max_secs = 100;
    bad.dispute_window_secs = 0;
    assert_eq!(c.try_init(&bad), Err(Ok(Error::InvalidConfig.into())));
    bad.dispute_window_secs = 1;
    bad.resolve_timeout_secs = 0;
    assert_eq!(c.try_init(&bad), Err(Ok(Error::InvalidConfig.into())));
    bad.resolve_timeout_secs = 1;
    c.init(&bad);
}

#[test]
fn mock_feed_risk_is_documented() {
    let f = Fixture::new();
    f.client().fund(&f.admin, &20);
    f.env.set_auths(&[]);
    f.price(102);
    f.env.mock_all_auths();
    f.reveal(&Claim::LiveStateMismatch);
    f.balances(20, 0, 0, 0);

    let readme = include_str!("../../README.md");
    assert!(readme.contains("publicly settable"));
    assert!(readme.contains("testnet pool small"));
    assert!(readme.contains("no economic claim"));
}

/// Passes a call on through `path`, one contract per step.
#[contract]
struct Forwarder;
#[contractimpl]
impl Forwarder {
    pub fn go(env: Env, mut path: Vec<Address>, to: Address, f: Symbol, id: u64) {
        match path.pop_front() {
            Some(next) => env.invoke_contract(
                &next,
                &symbol_short!("go"),
                (path, to, f, id).into_val(&env),
            ),
            None => env.invoke_contract(&to, &f, vec![&env, id.into_val(&env)]),
        }
    }
}

// The host runs 100 contracts inside each other. Behind 99 callers the guard is one too many.
#[test]
fn deep_caller_cannot_leave_the_challenge_flag_set() {
    // They need more stack than a test thread has.
    let thread = std::thread::Builder::new().stack_size(256 << 20);
    let test = || {
        for (name, wait) in [("finalize", 60), ("expire_caution", 90)] {
            let f = Fixture::new();
            let id = f.reveal(&f.evidence("ThinMarket"));
            f.advance(wait);
            let before = f.client().get(&id).phase;
            for depth in (90..100).rev() {
                let mut path = Vec::new(&f.env);
                for _ in 0..depth {
                    path.push_back(f.env.register(Forwarder, ()));
                }
                f.env.cost_estimate().budget().reset_unlimited();
                f.env.cost_estimate().disable_resource_limits();
                let first = path.pop_front().unwrap();
                let done = f
                    .env
                    .try_invoke_contract::<(), soroban_sdk::Error>(
                        &first,
                        &symbol_short!("go"),
                        (path, f.contract.clone(), Symbol::new(&f.env, name), id).into_val(&f.env),
                    )
                    .is_ok();
                assert_eq!(done, depth < 99, "{name} at depth {depth}");
                let r = f.client().get(&id);
                assert_eq!(r.caution, !done);
                if done {
                    break;
                }
                assert_eq!(r.phase, before);
            }
            f.assert_cleared();
        }
    };
    thread.spawn(test).unwrap().join().unwrap();
}
