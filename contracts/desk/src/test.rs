extern crate std;

use crate::wire::{Positions, Request, Reserve, ReserveConfig};
use crate::{
    Desk, DeskClient, Error, GuardAnswer, Outcome, Parts, PoolAnswer, PriceData, State, Target,
    CLAIM, CLAIM_CHANGE, MAX_PRICE, SCALE,
};
use collateral_price::{CollateralPrice, CollateralPriceClient};
use desk_feed::{DeskFeed, DeskFeedClient};
use guard::{Guard, GuardClient, FALLBACK_PRICE, NAV_DEVIATION, NAV_JUMP};
use mocks::{MockOracle, MockOracleClient};
use soroban_sdk::{
    contract, contractclient, contractimpl, contracttype,
    testutils::{Address as _, EnvTestConfig, Events, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, xdr, Address, Env, Event, String, Symbol, TryFromVal, Vec,
};
use std::{rc::Rc, string::ToString};

const BLEND_POOL: &[u8] = include_bytes!("../../collateral_price/testdata/blend_pool_v2.wasm");
const DAY: u64 = 86_400;
const START: u64 = 20_800 * DAY;
const ONE: i128 = 10_000_000;
/// Mainnet USTRY on 22 December 2026: Reflector DEX and Etherfuse's price contract.
const MARKET: i128 = 108_301_200_000_000;
const VALUE: i128 = 108_442_200_000_000;
const COLLATERAL: i128 = 120_000 * ONE;
const LIQUIDITY: i128 = 2_000_000 * ONE;
const STOCK: i128 = 1_000_000 * ONE;
const COLLATERAL_TOKENS: i128 = COLLATERAL / ONE;
const LOAN: i128 = 50 * ONE;

// Blend's InvalidHf.
const TOO_LARGE: Option<u32> = Some(1205);
const NO_PRICE: Option<u32> = Some(0);
/// The most that 120,000 dUSTRY allow at the published value and at USD 0.50.
const VALUE_LIMIT: i128 = 1_054_047_643_523;
const FALLEN_LIMIT: i128 = 485_995_140_047;

#[allow(dead_code)]
#[contractclient(name = "BlendClient")]
trait Blend {
    fn queue_set_reserve(env: Env, asset: Address, metadata: ReserveConfig);
    fn set_reserve(env: Env, asset: Address) -> u32;
    fn set_status(env: Env, pool_status: u32);
    fn get_reserve(env: Env, asset: Address) -> Reserve;
    fn get_positions(env: Env, address: Address) -> Positions;
    fn submit(
        env: Env,
        from: Address,
        spender: Address,
        to: Address,
        requests: Vec<Request>,
    ) -> Positions;
}

#[contracttype]
pub struct PoolBackstopData {
    pub blnd: i128,
    pub q4w_pct: i128,
    pub shares: i128,
    pub token_spot_price: i128,
    pub tokens: i128,
    pub usdc: i128,
}

/// A pool asks its backstop only whether it is large enough.
#[contract]
struct Backstop;
#[contractimpl]
impl Backstop {
    pub fn pool_data(_env: Env, _pool: Address) -> PoolBackstopData {
        PoolBackstopData {
            blnd: 1_000_000 * ONE,
            q4w_pct: 0,
            shares: ONE,
            token_spot_price: ONE,
            tokens: ONE,
            usdc: 1_000_000 * ONE,
        }
    }
}

// The same values as in scripts/src/desk/config.ts.
fn reserve_config(c_factor: u32, l_factor: u32, supply_cap: i128) -> ReserveConfig {
    ReserveConfig {
        index: 0,
        decimals: 7,
        c_factor,
        l_factor,
        util: 8_000_000,
        max_util: 9_500_000,
        r_base: 50_000,
        r_one: 500_000,
        r_two: 1_000_000,
        r_three: 10_000_000,
        reactivity: 20,
        supply_cap,
        enabled: true,
    }
}

fn guard_config(
    env: &Env,
    feeds: [&Address; 2],
    asset: &Address,
    max_age_secs: u64,
    nav: Option<guard::NavConfig>,
) -> guard::AssetConfig {
    let feed = |contract: &Address| guard::Feed {
        source: guard::Source::Sep40(guard::Sep40 {
            contract: contract.clone(),
            asset: guard::Asset::Stellar(asset.clone()),
        }),
        max_age_secs,
    };
    guard::AssetConfig {
        sources: vec![env, feed(feeds[0]), feed(feeds[1])],
        fx: Vec::new(env),
        token: None,
        watch_holders: Vec::new(env),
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
        attesters: Vec::new(env),
        min_attesters: 0,
        issuer: feeds[0].clone(),
        challenge_contract: None,
    }
}

struct Fixture {
    env: Env,
    parts: Parts,
    desk: Address,
}

impl Fixture {
    // The same steps as scripts/src/desk/deploy.ts, with Blend's own pool code.
    fn new() -> Self {
        Self::with(true)
    }

    // Without `lower` the comparing pool reads its guard itself.
    fn with(lower: bool) -> Self {
        Self::starting(lower, MARKET, VALUE)
    }

    fn starting(lower: bool, market: i128, value: i128) -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.cost_estimate().budget().reset_unlimited();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_timestamp(START);
        // Blend's constructor wants its admin's signature below the root call.
        env.mock_all_auths_allowing_non_root_auth();
        let desk = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = || {
            env.register_stellar_asset_contract_v2(admin.clone())
                .address()
        };
        let (collateral, loan) = (token(), token());
        let [feed_a, feed_b, value_feed] = [(); 3].map(|()| env.register(DeskFeed, (&desk,)));
        let [market_mirror, value_mirror] = [market, value].map(|price| {
            let id = env.register(MockOracle, ());
            set_mirror(&env, &id, price, START - 60);
            id
        });
        let new_guard = |nav| {
            let id = env.register(Guard, (&admin, &feed_a, &1u64));
            let client = GuardClient::new(&env, &id);
            for (asset, age, nav) in [(&collateral, 1_800, nav), (&loan, DAY, None)] {
                client.set_asset(
                    &guard::Asset::Stellar(asset.clone()),
                    &guard_config(&env, [&feed_a, &feed_b], asset, age, nav),
                );
            }
            client.propose_admin(&desk);
            id
        };
        let market_guard = new_guard(None);
        let both_guard = new_guard(Some(guard::NavConfig {
            publishers: vec![&env, desk.clone()],
            nav_quorum: 1,
            max_age_secs: 4 * DAY,
            quote: guard::Quote::Usd,
            expected_daily_accrual_bps: 1,
            jump_tolerance_bps: 20,
            nav_agree_bps: 10,
        }));
        let both_oracle = if lower {
            let listed = vec![&env, collateral_price::Asset::Stellar(collateral.clone())];
            env.register(
                CollateralPrice,
                (&both_guard, listed, 7_200u64, 3_000u64, 900u64, 1_000u32),
            )
        } else {
            both_guard.clone()
        };
        let backstop = env.register(Backstop, ());
        let new_pool = |oracle: &Address| {
            let name = String::from_str(&env, "RWA guard desk");
            let id = env.register(
                BLEND_POOL,
                (
                    &admin,
                    name,
                    oracle,
                    1_000_000u32,
                    4u32,
                    0i128,
                    &backstop,
                    &collateral,
                ),
            );
            let pool = BlendClient::new(&env, &id);
            for (asset, c_factor, l_factor, cap) in [
                (&collateral, 9_000_000, 0, 1_200_000 * ONE),
                (&loan, 0, 9_000_000, 1_000_000_000 * ONE),
            ] {
                pool.queue_set_reserve(asset, &reserve_config(c_factor, l_factor, cap));
                pool.set_reserve(asset);
            }
            pool.set_status(&0);
            StellarAssetClient::new(&env, &loan).mint(&admin, &LIQUIDITY);
            pool.submit(&admin, &admin, &admin, &request(&env, 0, &loan, LIQUIDITY));
            id
        };
        let parts = Parts {
            market_pool: new_pool(&market_guard),
            value_pool: new_pool(&value_feed),
            both_pool: new_pool(&both_oracle),
            market_mirror,
            value_mirror,
            feed_a,
            feed_b,
            value_feed,
            market_guard,
            both_guard,
            both_oracle,
            collateral,
            loan,
        };
        StellarAssetClient::new(&env, &parts.collateral).mint(&desk, &(3 * COLLATERAL + STOCK));
        StellarAssetClient::new(&env, &parts.loan).mint(&desk, &(100_000 * ONE));
        // From here on nobody signs anything: visitors have no role and need none.
        env.set_auths(&[]);
        env.ledger().set_timestamp(START + 1);
        env.register_at(&desk, Desk, (parts.clone(), COLLATERAL));
        Self { env, parts, desk }
    }

    fn client(&self) -> DeskClient<'_> {
        DeskClient::new(&self.env, &self.desk)
    }

    // Moves on without the mirrors, as if they had stopped.
    fn alone_at(&self, timestamp: u64) -> &Self {
        self.env.ledger().set_timestamp(timestamp);
        self
    }

    fn at(&self, timestamp: u64) -> &Self {
        for mirror in [&self.parts.market_mirror, &self.parts.value_mirror] {
            let asset = mocks::Asset::Other(Symbol::new(&self.env, "USTRY"));
            let last = MockOracleClient::new(&self.env, mirror).lastprice(&asset);
            set_mirror(&self.env, mirror, last.unwrap().price, timestamp - 60);
        }
        self.alone_at(timestamp)
    }

    fn pools(&self) -> [BlendClient<'_>; 3] {
        let p = &self.parts;
        [&p.market_pool, &p.value_pool, &p.both_pool].map(|id| BlendClient::new(&self.env, id))
    }

    fn guard(&self, id: &Address) -> guard::GuardReport {
        GuardClient::new(&self.env, id).status(&self.asset())
    }

    fn asset(&self) -> guard::Asset {
        guard::Asset::Stellar(self.parts.collateral.clone())
    }

    fn balance(&self, asset: &Address, holder: &Address) -> i128 {
        TokenClient::new(&self.env, asset).balance(holder)
    }

    /// Everything an attack touches, except for the desk's dUSD.
    fn state(&self) -> std::vec::Vec<std::string::String> {
        let p = &self.parts;
        let mut all = std::vec![];
        for feed in [&p.feed_a, &p.feed_b, &p.value_feed] {
            let asset = desk_feed::Asset::Stellar(p.collateral.clone());
            let price = DeskFeedClient::new(&self.env, feed).lastprice(&asset);
            all.push(std::format!("{price:?}"));
        }
        for id in [&p.market_guard, &p.both_guard] {
            let guard = GuardClient::new(&self.env, id);
            // `evaluate` reads every stored flag, fallback and value.
            let (stored, now) = (guard.status(&self.asset()), guard.evaluate(&self.asset()));
            assert_eq!(stored, now);
            all.push(std::format!(
                "{stored:?} {:?}",
                guard.pending_nav(&self.asset())
            ));
        }
        for pool in self.pools() {
            let of = pool.get_positions(&self.desk);
            assert!(of.liabilities.is_empty() && of.supply.is_empty());
            all.push(std::format!("{:?}", of.collateral));
            for asset in [&p.collateral, &p.loan] {
                let data = pool.get_reserve(asset).data;
                all.push(std::format!("{} {}", data.b_supply, data.d_supply));
            }
            all.push(std::format!(
                "{}",
                self.balance(&p.collateral, &pool.address)
            ));
        }
        all.push(std::format!("{}", self.balance(&p.collateral, &self.desk)));
        all
    }

    // An attack that leaves everything as it was. Blend's rounding may cost the desk a little.
    fn attack(&self, target: Target, price: i128) -> Outcome {
        self.env.cost_estimate().budget().reset_unlimited();
        self.client().sync();
        let (state, dusd) = (self.state(), self.balance(&self.parts.loan, &self.desk));
        let outcome = self.client().attack(&target, &price);
        assert_eq!(self.state(), state);
        let cost = dusd - self.balance(&self.parts.loan, &self.desk);
        assert!((0..=8).contains(&cost), "cost {cost}");
        let fall = target == Target::Market && price < outcome.value.price;
        assert_eq!(outcome.asked > outcome.honest_limit, !fall);
        outcome
    }

    /// An account with trustlines for both tokens. `Address::generate` makes contract addresses.
    fn account(&self) -> Address {
        let xdr::ScAddress::Contract(xdr::ContractId(seed)) = Address::generate(&self.env).into()
        else {
            unreachable!()
        };
        let account_id = xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256(seed.0)));
        for token in [&self.parts.collateral, &self.parts.loan] {
            // "aaa:" and the issuer.
            let name = TokenClient::new(&self.env, token).name().to_string();
            let xdr::ScAddress::Account(issuer) = Address::from_str(&self.env, &name[4..]).into()
            else {
                unreachable!()
            };
            let asset = xdr::TrustLineAsset::CreditAlphanum4(xdr::AlphaNum4 {
                asset_code: xdr::AssetCode4(*b"aaa\0"),
                issuer,
            });
            let key = xdr::LedgerKey::Trustline(xdr::LedgerKeyTrustLine {
                account_id: account_id.clone(),
                asset: asset.clone(),
            });
            let entry = xdr::LedgerEntry {
                last_modified_ledger_seq: 0,
                data: xdr::LedgerEntryData::Trustline(xdr::TrustLineEntry {
                    account_id: account_id.clone(),
                    asset,
                    balance: 0,
                    limit: i64::MAX,
                    flags: 1,
                    ext: xdr::TrustLineEntryExt::V0,
                }),
                ext: xdr::LedgerEntryExt::V0,
            };
            let host = self.env.host();
            host.add_ledger_entry(&Rc::new(key), &Rc::new(entry), None)
                .unwrap();
        }
        Address::try_from_val(&self.env, &xdr::ScAddress::Account(account_id)).unwrap()
    }

    fn borrower(&self) -> Address {
        let user = self.account();
        self.env.mock_all_auths();
        self.client().claim(&user);
        self.env.set_auths(&[]);
        user
    }

    fn submit(&self, pool: usize, user: &Address, kind: u32, asset: &Address, amount: i128) {
        self.env.mock_all_auths();
        self.pools()[pool].submit(user, user, user, &request(&self.env, kind, asset, amount));
        self.env.set_auths(&[]);
    }
}

fn request(env: &Env, request_type: u32, asset: &Address, amount: i128) -> Vec<Request> {
    vec![
        env,
        Request {
            request_type,
            address: asset.clone(),
            amount,
        },
    ]
}

fn set_mirror(env: &Env, mirror: &Address, price: i128, timestamp: u64) {
    MockOracleClient::new(env, mirror).set_sep(
        &mocks::Asset::Other(Symbol::new(env, "USTRY")),
        &mocks::PriceData { price, timestamp },
        &14,
    );
}

fn answer(price: Option<i128>, paid: i128, refusal: Option<u32>) -> PoolAnswer {
    PoolAnswer {
        price,
        paid,
        refusal,
    }
}

fn guard(state: State, reasons: u32) -> GuardAnswer {
    GuardAnswer { state, reasons }
}

fn normal() -> GuardAnswer {
    guard(State::Normal, 0)
}

fn halt() -> GuardAnswer {
    guard(State::Halt, NAV_DEVIATION | FALLBACK_PRICE)
}

#[test]
fn a_false_market_price_empties_only_the_pool_that_reads_the_market() {
    let f = Fixture::new();
    let o = f.attack(Target::Market, 10 * SCALE);
    // 120,000 dUSTRY at USD 10, times 0.9 and 0.9, over 1.00001. Honest credit is 105,000 dUSD.
    assert_eq!(o.asked, 9_719_902_800_971);
    assert_eq!(o.honest_limit / ONE, 105_404);
    assert_eq!(o.market_pool, answer(Some(10 * SCALE), o.asked, None));
    assert_eq!(o.value_pool, answer(Some(VALUE), 0, TOO_LARGE));
    // The guard halts, the pool goes on at the published value and pays an honest loan.
    assert_eq!(o.both_pool, answer(Some(VALUE), 0, TOO_LARGE));
    assert_eq!((o.market_guard, o.both_guard), (normal(), halt()));
    assert_eq!(o.honest_loan.paid, o.honest_loan.asked);
    assert_eq!(o.honest_loan.refusal, None);
    assert_eq!(o.honest_loan.paid / ONE, 105_267);
    assert_eq!(o.market_worth, 1_299_614_400_000); // 129,961.44 dUSD
    assert_eq!((o.collateral, o.timestamp), (COLLATERAL, START + 1));
    assert_eq!((o.market.price, o.value.price), (MARKET, VALUE));
    assert_eq!(o.market_age_secs, 61);
}

#[test]
fn a_false_value_empties_only_the_pool_that_reads_the_value() {
    let f = Fixture::new();
    let o = f.attack(Target::Value, 10 * SCALE);
    assert_eq!(o.market_pool, answer(Some(MARKET), 0, TOO_LARGE));
    assert_eq!(o.value_pool, answer(Some(10 * SCALE), o.asked, None));
    // The guard's limit for one step keeps the false value out. It goes on with the old one.
    assert_eq!(o.both_pool, answer(Some(MARKET), 0, TOO_LARGE));
    assert_eq!(o.market_guard, normal());
    assert_eq!(o.both_guard, guard(State::Caution, NAV_JUMP));
    // An honest loan is still paid, up to the last unit of its limit.
    assert_eq!(
        (o.honest_loan.asked, o.honest_loan.refusal),
        (o.honest_loan.paid, None)
    );
    assert_eq!(o.honest_loan.paid / ONE, 105_267);
}

#[test]
fn in_a_real_fall_only_the_pool_that_reads_the_value_pays() {
    let f = Fixture::new();
    let o = f.attack(Target::Market, SCALE / 2);
    // 120,000 dUSTRY at the published value, times 0.9 and 0.9, over 1.00001. Worth 60,000.
    assert_eq!((o.asked, o.honest_limit), (VALUE_LIMIT, VALUE_LIMIT));
    assert_eq!(o.market_worth, 60_000 * ONE);
    assert_eq!(o.market_pool, answer(Some(SCALE / 2), 0, TOO_LARGE));
    assert_eq!(o.value_pool, answer(Some(VALUE), VALUE_LIMIT, None));
    assert_eq!(o.both_pool, answer(None, 0, NO_PRICE));
    assert_eq!((o.market_guard, o.both_guard), (normal(), halt()));
    // The cost of comparing: no loan at all until the fall has lasted.
    assert_eq!((o.honest_loan.paid, o.honest_loan.refusal), (0, NO_PRICE));
    assert_eq!(o.honest_loan.asked, FALLEN_LIMIT);
    // The same for the least price, and for a market just below the value.
    let o = f.attack(Target::Market, 1);
    assert_eq!((o.value_pool.paid, o.market_worth), (VALUE_LIMIT, 0));
    let o = f.attack(Target::Market, VALUE - VALUE / 250);
    assert_eq!(o.value_pool.paid, VALUE_LIMIT);
    assert_eq!(o.market_pool.refusal, TOO_LARGE);
    assert_eq!(o.both_pool.refusal, TOO_LARGE);
    assert_eq!(o.honest_loan.refusal, None);
}

#[test]
fn a_pool_that_reads_the_guard_itself_stops_lending() {
    let f = Fixture::with(false);
    for target in [Target::Market, Target::Both] {
        let o = f.attack(target, 10 * SCALE);
        assert_eq!(o.both_pool, answer(None, 0, NO_PRICE));
        assert_eq!((o.honest_loan.paid, o.honest_loan.refusal), (0, NO_PRICE));
    }
    let o = f.attack(Target::Value, 10 * SCALE);
    assert_eq!(o.both_pool, answer(Some(MARKET), 0, TOO_LARGE));
}

#[test]
fn attacks_do_not_disturb_the_clock_of_a_real_fall() {
    let f = Fixture::new();
    let low = VALUE * 95 / 100;
    let oracle = CollateralPriceClient::new(&f.env, &f.parts.both_oracle);
    let asset = collateral_price::Asset::Stellar(f.parts.collateral.clone());
    let fall = START + 600;
    for step in 0..=9 {
        let ts = fall + step * 800;
        set_mirror(&f.env, &f.parts.market_mirror, low, ts - 60);
        f.env.cost_estimate().budget().reset_unlimited();
        f.alone_at(ts).client().sync();
        let memory = oracle.observe(&asset).unwrap();
        // Nothing of an earlier attack is among the prices it remembers.
        assert_eq!(memory.since, fall);
        assert!(memory
            .samples
            .values()
            .iter()
            .all(|s| (s.low, s.high) == (low, low)));
        // After two hours the pool lends at the market's price, not before.
        let price = (step == 9).then_some(low);
        assert_eq!(oracle.lastprice(&asset).map(|p| p.price), price);
        if step % 4 != 1 {
            continue; // Enough to disturb the clock, if they did.
        }
        // A price above, one that agrees with the value, a false value.
        for (target, false_price) in [
            (Target::Market, 10 * SCALE),
            (Target::Market, VALUE),
            (Target::Value, 10 * SCALE),
        ] {
            f.attack(target, false_price);
            assert_eq!(oracle.lastprice(&asset).map(|p| p.price), price);
        }
    }
    // Now an honest loan at the fallen price is paid.
    let o = f.attack(Target::Market, low);
    assert_eq!(o.both_pool, answer(Some(low), 0, TOO_LARGE));
    assert_eq!(o.honest_loan.refusal, None);
}

#[test]
fn a_false_low_value_stops_the_comparing_pool_only_while_it_waits() {
    let f = Fixture::new();
    let o = f.attack(Target::Value, SCALE / 2);
    // The guard goes on at the market's price. The lower value that waits there stops the pool.
    assert_eq!(o.both_guard, guard(State::Caution, NAV_JUMP));
    assert_eq!(o.both_pool, answer(None, 0, NO_PRICE));
    assert_eq!((o.honest_loan.paid, o.honest_loan.refusal), (0, NO_PRICE));
    assert_eq!(o.market_pool, answer(Some(MARKET), 0, TOO_LARGE));
    assert_eq!(o.value_pool, answer(Some(SCALE / 2), 0, TOO_LARGE));
    let user = f.borrower();
    f.submit(2, &user, 2, &f.parts.collateral, CLAIM);
    f.submit(2, &user, 4, &f.parts.loan, LOAN);
}

#[test]
fn after_an_observed_fall_a_lifted_market_empties_only_the_market_pool() {
    let f = Fixture::new();
    let low = VALUE * 85 / 100;
    set_mirror(&f.env, &f.parts.market_mirror, low, START + 540);
    f.alone_at(START + 600).client().sync();
    CollateralPriceClient::new(&f.env, &f.parts.both_oracle).observe(
        &collateral_price::Asset::Stellar(f.parts.collateral.clone()),
    );
    // One price inside the guard's band and one far above.
    for price in [VALUE + VALUE / 250, 10 * SCALE] {
        let o = f.attack(Target::Market, price);
        assert_eq!(o.market_pool, answer(Some(price), o.asked, None));
        assert_eq!(o.both_pool, answer(None, 0, NO_PRICE));
        assert_eq!(o.market_worth, COLLATERAL * low / SCALE);
    }
}

#[test]
fn both_false_at_once_still_meets_the_limit_for_one_step() {
    let f = Fixture::new();
    let o = f.attack(Target::Both, 10 * SCALE);
    assert_eq!(o.market_pool, answer(Some(10 * SCALE), o.asked, None));
    assert_eq!(o.value_pool, answer(Some(10 * SCALE), o.asked, None));
    // The value is contested too, so there is no price to go on with.
    assert_eq!(o.both_pool, answer(None, 0, NO_PRICE));
    let reasons = NAV_DEVIATION | NAV_JUMP | FALLBACK_PRICE;
    assert_eq!(o.both_guard, guard(State::Halt, reasons));
}

#[test]
fn asks_for_as_much_as_blend_lets_out() {
    let f = Fixture::new();
    // 120,000 dUSTRY at USD 5, times 0.9 and 0.9, over Blend's minimum health of 1.00001.
    let o = f.attack(Target::Market, 5 * SCALE);
    assert_eq!((o.asked, o.market_pool.paid), (4_859_951_400_485, o.asked));
    for target in [Target::Market, Target::Value, Target::Both] {
        assert_eq!(f.attack(target, MAX_PRICE).asked, LIQUIDITY * 95 / 100);
    }
}

#[test]
fn a_low_or_honest_price_gets_no_loan() {
    let f = Fixture::new();
    // The value pool refuses one unit more than its own honest limit.
    for price in [1, MARKET, VALUE] {
        for target in [Target::Market, Target::Value, Target::Both] {
            if target == Target::Market && price < VALUE {
                continue; // A fall, tested on its own.
            }
            let o = f.attack(target, price);
            assert_eq!(o.asked, o.honest_limit + 1);
            for pool in [&o.market_pool, &o.value_pool, &o.both_pool] {
                assert!(pool.paid == 0 && pool.refusal.is_some());
            }
            assert_eq!(o.value_pool.refusal, TOO_LARGE);
        }
    }
}

#[test]
fn inside_its_band_the_guard_lends_on_the_false_price_too() {
    let f = Fixture::new();
    let price = VALUE + VALUE / 250; // 0.4%, the band is 0.5%.
    let o = f.attack(Target::Market, price);
    assert_eq!(o.market_pool, answer(Some(price), o.asked, None));
    assert_eq!(o.both_pool, o.market_pool);
    assert_eq!(o.value_pool.refusal, TOO_LARGE);
    // At most the band more than an honest loan.
    assert!((o.asked - o.honest_limit) * 1000 / o.honest_limit <= 4);
}

#[test]
fn a_small_false_value_is_adopted_and_taken_back() {
    let f = Fixture::new();
    let step = VALUE / 500; // Exactly the guard's limit of 0.2%.
    for _ in 0..3 {
        for price in [VALUE + step, VALUE - step] {
            for target in [Target::Value, Target::Both] {
                let o = f.attack(target, price);
                assert_eq!(o.both_guard.reasons, 0);
                assert_eq!(f.guard(&f.parts.both_guard).nav_usd, Some(VALUE));
            }
        }
    }
}

#[test]
fn input_is_bounded() {
    let f = Fixture::new();
    for price in [i128::MIN, -1, 0, MAX_PRICE + 1, i128::MAX] {
        assert_eq!(
            f.client()
                .try_attack(&Target::Market, &price)
                .unwrap_err()
                .unwrap(),
            Error::InvalidPrice.into()
        );
    }
}

#[test]
fn emits_the_returned_outcome() {
    let f = Fixture::new();
    let outcome = f.client().attack(&Target::Market, &(10 * SCALE));
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.desk),
        [crate::Attacked { outcome }.to_xdr(&f.env, &f.desk)]
    );
}

#[test]
fn attacks_in_one_ledger_do_not_disturb_each_other() {
    let f = Fixture::new();
    // Also in the ledger in which the upkeep is due.
    for ts in [START + 1, START + 1 + DAY] {
        f.at(ts);
        for target in [Target::Market, Target::Value, Target::Both] {
            let first = f.attack(target, 10 * SCALE);
            f.attack(target, SCALE / 2);
            assert_eq!(f.attack(target, 10 * SCALE), first);
        }
    }
}

#[test]
fn interest_and_rounding_do_not_lock_the_desk() {
    let f = Fixture::new();
    for pool in 0..3 {
        let user = f.borrower();
        f.submit(pool, &user, 2, &f.parts.collateral, CLAIM);
        f.submit(pool, &user, 4, &f.parts.loan, LOAN);
    }
    for month in [1, 4, 8] {
        f.at(START + month * 30 * DAY);
        for target in [Target::Market, Target::Value, Target::Both] {
            let o = f.attack(target, 500 * SCALE);
            assert_eq!(o.market_pool.paid > 0, target != Target::Value);
            assert_eq!(o.value_pool.paid > 0, target != Target::Market);
        }
    }
    let rate = f.pools()[0].get_reserve(&f.parts.loan).data.d_rate;
    assert!(rate > 1_000_000_000_000);
}

#[test]
fn a_stranger_cannot_reach_the_collateral_the_feeds_or_the_guards() {
    let f = Fixture::new();
    let thief = Address::generate(&f.env);
    for pool in f.pools() {
        let take = request(&f.env, 3, &f.parts.collateral, COLLATERAL);
        assert!(pool.try_submit(&f.desk, &f.desk, &thief, &take).is_err());
    }
    for feed in [&f.parts.feed_a, &f.parts.feed_b, &f.parts.value_feed] {
        let data = desk_feed::PriceData {
            price: SCALE,
            timestamp: START,
        };
        let asset = desk_feed::Asset::Stellar(f.parts.collateral.clone());
        assert!(DeskFeedClient::new(&f.env, feed)
            .try_set_price(&asset, &data)
            .is_err());
    }
    for id in [&f.parts.market_guard, &f.parts.both_guard] {
        let guard = GuardClient::new(&f.env, id);
        assert!(guard.setup_finalized());
        assert!(guard.try_admin_halt(&f.asset(), &true).is_err());
        assert!(guard.try_guardian_halt(&f.asset()).is_err());
    }
}

#[test]
fn a_visitor_claims_borrows_and_repays() {
    let f = Fixture::new();
    f.at(START + 5 * DAY);
    let user = f.borrower();
    let Parts {
        collateral, loan, ..
    } = &f.parts;
    f.submit(2, &user, 2, collateral, CLAIM);
    f.submit(2, &user, 4, loan, LOAN);
    assert_eq!(f.balance(collateral, &user), 0);
    // dUSTRY itself cannot be borrowed.
    f.env.mock_all_auths();
    let short = request(&f.env, 4, collateral, 1);
    let answer = f.pools()[2].try_submit(&user, &user, &user, &short);
    assert!(answer.is_err());
    f.env.set_auths(&[]);
    assert_eq!(f.balance(loan, &user), LOAN + CLAIM_CHANGE);
    // The attack does not touch the visitor's loan.
    f.attack(Target::Market, 10 * SCALE);
    // Paying back needs no price. More than the debt may be sent, the rest comes back.
    f.alone_at(START + 6 * DAY);
    let guard = GuardClient::new(&f.env, &f.parts.both_guard);
    assert_eq!(guard.refresh(&f.asset()).state, guard::State::Halt);
    f.submit(2, &user, 5, loan, LOAN + CLAIM_CHANGE);
    f.submit(2, &user, 3, collateral, CLAIM);
    assert_eq!(f.balance(collateral, &user), CLAIM);
    let interest = CLAIM_CHANGE - f.balance(loan, &user);
    assert!((1..ONE / 100).contains(&interest), "interest {interest}");
}

#[test]
fn follows_the_mirrors_and_attacks_on_the_last_price_when_they_fail() {
    let f = Fixture::new();
    let p = &f.parts;
    let (market, value) = (MARKET + SCALE / 1000, VALUE + SCALE / 1000);
    set_mirror(&f.env, &p.market_mirror, market, START + 100);
    set_mirror(&f.env, &p.value_mirror, value, START + 200);
    f.alone_at(START + 300).client().sync();
    let honest = |price, timestamp| PriceData { price, timestamp };
    for (ts, broken) in [(300, false), (30 * DAY, false), (30 * DAY + 60, true)] {
        if broken {
            set_mirror(&f.env, &p.market_mirror, 0, START + ts);
            set_mirror(&f.env, &p.value_mirror, MAX_PRICE + 1, START + ts);
        }
        f.alone_at(START + ts);
        for target in [Target::Market, Target::Value, Target::Both] {
            let o = f.attack(target, 10 * SCALE);
            assert_eq!(o.market, honest(market, START + 100));
            assert_eq!(o.value, honest(value, START + 200));
            assert_eq!(o.market_pool.paid > 0, target != Target::Value);
            assert_eq!(o.value_pool.paid > 0, target != Target::Market);
            assert_eq!(o.both_pool.paid, 0);
            // Afterwards an old price is old again.
            let state = f.guard(&p.both_guard).state;
            assert_eq!(state == guard::State::Normal, ts == 300);
        }
    }
}

#[test]
fn recovers_when_a_stranger_stores_a_halt_after_a_pause() {
    let f = Fixture::new();
    f.alone_at(START + 3 * DAY);
    for id in [&f.parts.market_guard, &f.parts.both_guard] {
        for asset in [&f.parts.collateral, &f.parts.loan] {
            let guard = GuardClient::new(&f.env, id);
            let report = guard.refresh(&guard::Asset::Stellar(asset.clone()));
            assert_eq!(report.state, guard::State::Halt);
        }
    }
    f.at(START + 3 * DAY);
    let o = f.client().attack(&Target::Value, &(10 * SCALE));
    assert_eq!(o.market_pool, answer(Some(MARKET), 0, TOO_LARGE));
    assert_eq!(o.both_pool.price, Some(MARKET));
    assert!(o.value_pool.paid > 0);
    f.attack(Target::Market, 10 * SCALE);
}

#[test]
fn a_stranger_cannot_halt_the_loan_asset_between_two_upkeeps() {
    let f = Fixture::new();
    f.alone_at(START + 43_199);
    for id in [&f.parts.market_guard, &f.parts.both_guard] {
        let report =
            GuardClient::new(&f.env, id).refresh(&guard::Asset::Stellar(f.parts.loan.clone()));
        assert_eq!(report.state, guard::State::Normal);
    }
}

#[test]
fn a_stopped_mirror_ends_new_loans_after_half_an_hour_but_not_repayment() {
    let f = Fixture::new();
    let user = f.borrower();
    f.submit(2, &user, 2, &f.parts.collateral, CLAIM);
    let source = START - 60;
    let borrow = |timestamp| {
        f.alone_at(timestamp).env.mock_all_auths();
        let loan = request(&f.env, 4, &f.parts.loan, ONE);
        let answer = f.pools()[2].try_submit(&user, &user, &user, &loan);
        f.env.set_auths(&[]);
        answer.err().map(|e| e.unwrap())
    };
    let no_price = |error: Option<soroban_sdk::Error>| {
        !error
            .unwrap()
            .is_type(soroban_sdk::xdr::ScErrorType::Contract)
    };
    f.alone_at(source + 1_800).client().sync();
    assert!(borrow(source + 1_800).is_none());
    // Nobody has to call anything for the pool to notice.
    assert!(no_price(borrow(source + 1_801)));
    f.client().sync();
    let report = f.guard(&f.parts.both_guard);
    assert_eq!(report.state, guard::State::Halt);
    assert_eq!(report.reasons, guard::NO_SOURCES | FALLBACK_PRICE);
    assert!(no_price(borrow(source + 1_801)));
    f.submit(2, &user, 5, &f.parts.loan, ONE + CLAIM_CHANGE);
    assert!(f.pools()[2].get_positions(&user).liabilities.is_empty());
}

#[test]
fn a_value_that_walks_slowly_gets_through_with_a_false_market() {
    let f = Fixture::new();
    let pays = |value: i128| {
        // The top of the guard's band around the value it holds. Above it the pool gets the value.
        let o = f.client().attack(&Target::Market, &(value + value / 200));
        o.both_pool.paid
    };
    let walk = |day: u64, value: i128| {
        set_mirror(&f.env, &f.parts.value_mirror, value, START);
        f.env.cost_estimate().budget().reset_unlimited();
        f.at(START + 1 + day * DAY).client().sync();
        f.guard(&f.parts.both_guard)
    };
    // 0.22% in a day is too fast, 0.21% is not.
    let report = walk(1, VALUE + VALUE * 22 / 10_000);
    assert_eq!((report.nav_usd, report.reasons), (Some(VALUE), NAV_JUMP));
    let grow = |value: i128| value + value * 21 / 10_000;
    // What the pool pays at the top of the band, times 0.9 and 0.9, over 1.00001.
    let loan = |value: i128| {
        let top = value + value / 200;
        COLLATERAL * top / SCALE * 81_000 / 100_001
    };
    let mut value = VALUE;
    for days in 1..=14 {
        value = grow(value);
        let report = walk(days + 1, value);
        assert_eq!(report.nav_usd, Some(value));
        if days == 13 {
            assert!((pays(value) - loan(value)).abs() < ONE);
        }
        // Then the true market contradicts the value and the guard halts at honest prices.
        assert_eq!(report.state == guard::State::Halt, days == 14);
    }
    // At this pace a loan exceeds what the collateral is really worth after 98 days.
    let mut days = 14;
    while loan(value) <= COLLATERAL * MARKET / SCALE {
        value = grow(value);
        days += 1;
    }
    assert_eq!(days, 98);
}

#[test]
fn attacks_that_use_up_the_publishing_time_stop_only_attacks_on_the_value() {
    let f = Fixture::new();
    let p = &f.parts;
    f.at(START + DAY).client().sync();
    let nav = || f.guard(&p.both_guard).nav_usd;
    // As after some 1,800 attacks.
    f.env.as_contract(&f.desk, || {
        let store = f.env.storage().instance();
        let mut held: crate::prices::Held = store.get(&crate::Key::Held).unwrap();
        held.published = START + DAY - 24;
        store.set(&crate::Key::Held, &held);
    });
    let mut made = 0;
    let refused = loop {
        f.env.cost_estimate().budget().reset_unlimited();
        // Inside the guard's limit for one step, which costs the most time.
        match f
            .client()
            .try_attack(&Target::Value, &(VALUE + VALUE / 1000))
        {
            Ok(_) => made += 1,
            Err(error) => break error.unwrap(),
        }
        assert_eq!(nav(), Some(VALUE));
    };
    assert_eq!(refused, Error::NoRoom.into());
    assert!((5..=12).contains(&made), "{made} attacks");
    let both = f.client().try_attack(&Target::Both, &SCALE);
    assert_eq!(both.unwrap_err().unwrap(), Error::NoRoom.into());

    // The value moves and must be published, but even the last second is taken.
    f.env.as_contract(&f.desk, || {
        let store = f.env.storage().instance();
        let mut held: crate::prices::Held = store.get(&crate::Key::Held).unwrap();
        held.published = START + DAY;
        store.set(&crate::Key::Held, &held);
    });
    let value = VALUE + VALUE / 1000;
    set_mirror(&f.env, &p.value_mirror, value, START + DAY);
    f.client().sync();
    f.borrower();
    for price in [10 * SCALE, SCALE / 2] {
        let o = f.attack(Target::Market, price);
        assert_eq!(o.honest_loan.refusal.is_none(), price > VALUE);
    }
    assert_eq!(nav(), Some(VALUE));
    // A few seconds later everything works again.
    f.alone_at(START + DAY + 5).client().sync();
    assert_eq!(nav(), Some(value));
    f.attack(Target::Value, 10 * SCALE);
}

#[test]
fn an_account_claims_once_and_with_its_own_consent() {
    let f = Fixture::new();
    let user = f.account();
    assert!(f.client().try_claim(&user).is_err());
    let user = f.borrower();
    f.env.mock_all_auths();
    let again = f.client().try_claim(&user).unwrap_err().unwrap();
    assert_eq!(again, Error::AlreadyClaimed.into());
    assert_eq!(f.balance(&f.parts.collateral, &user), CLAIM);
}

#[test]
fn an_attack_stays_the_same_when_the_whole_stock_is_borrowed_against() {
    let f = Fixture::new();
    let before = f.attack(Target::Market, 10 * SCALE);
    // One account stands for the 10,000 that the stock serves.
    let crowd = Address::generate(&f.env);
    f.env.mock_all_auths();
    TokenClient::new(&f.env, &f.parts.collateral).transfer(&f.desk, &crowd, &STOCK);
    let limit = VALUE_LIMIT / COLLATERAL_TOKENS * (STOCK / ONE) * 99 / 100;
    f.submit(0, &crowd, 2, &f.parts.collateral, STOCK);
    f.submit(0, &crowd, 4, &f.parts.loan, limit);
    let after = f.attack(Target::Market, 10 * SCALE);
    assert_eq!(after.market_pool, before.market_pool);
}

/// Claims for itself while it is created, as a factory could have thousands do.
#[contract]
struct Taker;
#[contractimpl]
impl Taker {
    pub fn __constructor(env: Env, desk: Address, expected: Error) {
        let answer = DeskClient::new(&env, &desk).try_claim(&env.current_contract_address());
        assert_eq!(answer.unwrap_err().unwrap(), expected.into());
    }
}

#[test]
fn a_contract_cannot_claim() {
    let f = Fixture::new();
    let taker = f.env.register(Taker, (&f.desk, Error::OnlyAccounts));
    assert_eq!(f.balance(&f.parts.collateral, &taker), 0);
    assert_eq!(f.balance(&f.parts.collateral, &f.desk), STOCK);
}

#[test]
fn an_attack_whose_false_value_would_stay_fails() {
    let f = Fixture::new();
    // Four values within a day, the lowest a day before the attack. The guard compares the way
    // back with that one too, and refuses it.
    for (hours, bps) in [(1, -15), (10, 0), (20, 15), (26, 15)] {
        let ts = START + hours * 3_600;
        let value = VALUE + VALUE * bps / 10_000;
        set_mirror(&f.env, &f.parts.value_mirror, value, ts - 60);
        set_mirror(&f.env, &f.parts.market_mirror, MARKET, ts - 60);
        f.alone_at(ts).client().sync();
    }
    let state = f.state();
    let price = VALUE + VALUE * 3 / 10_000;
    for target in [Target::Value, Target::Both] {
        let answer = f.client().try_attack(&target, &price);
        assert_eq!(answer.unwrap_err().unwrap(), Error::NotRestored.into());
        assert_eq!(f.state(), state);
    }
    f.attack(Target::Market, 10 * SCALE);
    // A value that the guard refuses changes neither value nor price. The guard only stays
    // cautious, because it refuses the way back too, until the lowest value is a day old.
    let guard = GuardClient::new(&f.env, &f.parts.both_guard);
    let before = guard.status(&f.asset());
    f.client().attack(&Target::Value, &(10 * SCALE));
    let after = guard.status(&f.asset());
    assert_eq!(after.state, guard::State::Caution);
    assert_eq!((after.nav_usd, after.price), (before.nav_usd, before.price));
    let ts = START + 40 * 3_600;
    let value = VALUE + VALUE * 15 / 10_000;
    set_mirror(&f.env, &f.parts.value_mirror, value, ts - 60);
    set_mirror(&f.env, &f.parts.market_mirror, MARKET, ts - 60);
    f.alone_at(ts).client().sync();
    assert_eq!(guard.status(&f.asset()).state, guard::State::Normal);
    f.attack(Target::Value, 10 * SCALE);
}

#[test]
fn an_attack_that_would_change_the_guards_last_price_fails() {
    let f = Fixture::new();
    let oracle = CollateralPriceClient::new(&f.env, &f.parts.both_oracle);
    let asset = collateral_price::Asset::Stellar(f.parts.collateral.clone());
    // The last good price is 0.4% below the value. Then the market falls by 15%, and later the
    // value rises, so that the last good price is outside the guard's band.
    let good = VALUE * 996 / 1000;
    set_mirror(&f.env, &f.parts.market_mirror, good, START + 60);
    f.alone_at(START + 120).client().sync();
    let (low, higher) = (VALUE * 85 / 100, VALUE + VALUE * 15 / 10_000);
    for step in 0..=9 {
        let ts = START + 600 + step * 800;
        set_mirror(&f.env, &f.parts.market_mirror, low, ts - 60);
        if step == 1 {
            set_mirror(&f.env, &f.parts.value_mirror, higher, ts - 60);
        }
        f.alone_at(ts).client().sync();
        oracle.observe(&asset);
    }
    let price = || oracle.lastprice(&asset).map(|p| p.price);
    assert_eq!(price(), Some(low));
    // Such a change would leave the comparing pool without a price for a window.
    let answer = f.client().try_attack(&Target::Market, &higher);
    assert_eq!(price(), Some(low));
    assert_eq!(answer.unwrap_err().unwrap(), Error::NotRestored.into());
    // The prices of the two stories change nothing.
    for story in [10 * SCALE, SCALE / 2] {
        f.attack(Target::Market, story);
        assert_eq!(price(), Some(low));
    }
}

/// Passes the call on, so that it reaches the guard from as deep as a stranger likes.
#[contract]
struct Forward;
#[contractimpl]
impl Forward {
    pub fn refresh(env: Env, mut route: Vec<Address>, guard: Address, asset: guard::Asset) {
        if let Some(next) = route.pop_back() {
            ForwardClient::new(&env, &next).refresh(&route, &guard, &asset);
        } else {
            GuardClient::new(&env, &guard).refresh(&asset);
        }
    }
}

#[test]
fn a_refresh_from_deep_inside_other_contracts_stops_nothing() {
    // A hundred native calls inside each other need more than a test's usual stack.
    std::thread::Builder::new()
        .stack_size(64 << 20)
        .spawn(refresh_from_every_depth)
        .unwrap()
        .join()
        .unwrap();
}

fn refresh_from_every_depth() {
    let f = Fixture::new();
    let user = f.borrower();
    let mut route = Vec::new(&f.env);
    let mut stored = 0;
    // The host allows 100 nested calls.
    for depth in 1..=100 {
        let entry = ForwardClient::new(&f.env, &f.env.register(Forward, ()));
        if depth >= 95 {
            for guard in [&f.parts.market_guard, &f.parts.both_guard] {
                for token in [&f.parts.loan, &f.parts.collateral] {
                    let asset = guard::Asset::Stellar(token.clone());
                    stored += u32::from(entry.try_refresh(&route, guard, &asset).is_ok());
                }
            }
        }
        route.push_back(entry.address);
    }
    // Some depths are fine and some are too deep.
    assert!((1..24).contains(&stored), "{stored} stored");
    for guard in [&f.parts.market_guard, &f.parts.both_guard] {
        let dollar = guard::Asset::Stellar(f.parts.loan.clone());
        assert_eq!(
            GuardClient::new(&f.env, guard).status(&dollar).state,
            guard::State::Normal
        );
    }
    f.env.mock_all_auths();
    f.pools()[2].submit(
        &user,
        &user,
        &user,
        &request(&f.env, 2, &f.parts.collateral, CLAIM),
    );
    f.pools()[2].submit(
        &user,
        &user,
        &user,
        &request(&f.env, 4, &f.parts.loan, 50 * ONE),
    );
    f.env.set_auths(&[]);
    f.borrower();
    let outcome = f.attack(Target::Market, 10 * SCALE);
    assert!(outcome.market_pool.paid > 0);
    assert_eq!(outcome.honest_loan.refusal, None);
}

/// During a false high price the comparing pool pays an honest loan of the usual size. The guard
/// holds a value that is up to 1 bp and twelve hours behind the mirrored one.
fn pays_an_honest_loan(f: &Fixture, ts: u64) {
    let o = f.alone_at(ts).attack(Target::Market, 10 * SCALE);
    let (asked, paid) = (o.honest_loan.asked, o.honest_loan.paid);
    assert_eq!((o.honest_loan.refusal, paid), (None, asked), "at {ts}");
    assert!(o.both_pool.paid == 0 && o.both_pool.refusal.is_some());
    let limit = COLLATERAL * o.market.price.min(o.value.price) / SCALE * 81 / 100;
    assert!((0..=limit / 5_000).contains(&(limit - asked)), "at {ts}");
}

#[test]
fn an_honest_loan_is_paid_while_the_value_moves_between_two_upkeeps() {
    let f = Fixture::new();
    for step in 0..=12 {
        let ts = START + 600 + step * 300;
        // 0.0035 bp in five minutes, as the real value.
        let value = VALUE + VALUE * 35 * i128::from(step) / 100_000_000;
        set_mirror(&f.env, &f.parts.value_mirror, value, ts - 60);
        set_mirror(&f.env, &f.parts.market_mirror, value * 1001 / 1000, ts - 60);
        pays_an_honest_loan(&f, ts);
    }
}

// Rows of scripts/data/ustry as the mirrors would have had them: time, time and price of the
// market, time and price of the value. An hour with the market above the value, the longest
// silence of both sources, a market price a hundred times too high, and the widest other gap.
#[test]
fn an_honest_loan_is_paid_at_prices_of_the_recorded_year() {
    for part in include_str!("../testdata/ustry.csv").split("\n\n") {
        let rows: std::vec::Vec<std::vec::Vec<i128>> = part
            .lines()
            .map(|row| row.split(',').map(|n| n.parse().unwrap()).collect())
            .collect();
        let f = Fixture::starting(true, rows[0][2], rows[0][4]);
        let shifted = |time: i128| (time - rows[0][0]) as u64 + START + 600;
        for row in &rows {
            set_mirror(&f.env, &f.parts.market_mirror, row[2], shifted(row[1]));
            set_mirror(&f.env, &f.parts.value_mirror, row[4], shifted(row[3]));
            pays_an_honest_loan(&f, shifted(row[0]));
        }
    }
}
