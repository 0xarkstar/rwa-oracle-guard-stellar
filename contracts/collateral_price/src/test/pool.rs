//! Blend's published pool code with this contract as its oracle.
use super::*;
use soroban_sdk::{
    contract, contractclient, contractimpl, contracttype, token::StellarAssetClient, Map, String,
};

const BLEND_POOL: &[u8] = include_bytes!("../../testdata/blend_pool_v2.wasm");
const ONE: i128 = 10_000_000;
const SUPPLY: u32 = 0;
const SUPPLY_COLLATERAL: u32 = 2;
const BORROW: u32 = 4;
const REPAY: u32 = 5;

// blend-contracts-v2, pool/src/contract.rs, storage.rs, pool/actions.rs and auctions/auction.rs.
#[contracttype]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
pub struct ReserveConfig {
    pub index: u32,
    pub decimals: u32,
    pub c_factor: u32,
    pub l_factor: u32,
    pub util: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_two: u32,
    pub r_three: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub enabled: bool,
}

#[contracttype]
#[derive(Debug)]
pub struct AuctionData {
    pub bid: Map<Address, i128>,
    pub lot: Map<Address, i128>,
    pub block: u32,
}

#[allow(dead_code)]
#[contractclient(name = "BlendClient")]
trait Blend {
    fn queue_set_reserve(env: Env, asset: Address, metadata: ReserveConfig);
    fn set_reserve(env: Env, asset: Address) -> u32;
    fn set_status(env: Env, pool_status: u32);
    fn submit(
        env: Env,
        from: Address,
        spender: Address,
        to: Address,
        requests: Vec<Request>,
    ) -> Positions;
    fn new_auction(
        env: Env,
        auction_type: u32,
        user: Address,
        bid: Vec<Address>,
        lot: Vec<Address>,
        percent: u32,
    ) -> AuctionData;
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

pub(super) struct Pool {
    pub(super) f: Fixture,
    id: Address,
    user: Address,
}

impl Pool {
    /// The user holds 1,000 tokens and has supplied 100 of them.
    pub(super) fn new() -> Self {
        Self::with(|_| {})
    }

    pub(super) fn with(change: impl Fn(&mut guard::AssetConfig)) -> Self {
        Self::waiting(WAIT, change)
    }

    pub(super) fn waiting(wait: u64, change: impl Fn(&mut guard::AssetConfig)) -> Self {
        let f = Fixture::waiting(wait, change);
        let env = &f.env;
        let backstop = env.register(Backstop, ());
        let id = env.register(
            BLEND_POOL,
            (
                &f.admin,
                String::from_str(env, "collateral price"),
                &f.oracle,
                1_000_000u32,
                4u32,
                0i128,
                &backstop,
                &f.token,
            ),
        );
        let pool = BlendClient::new(env, &id);
        // A liability factor of zero is what keeps the listed token from being borrowed.
        for (asset, c_factor, l_factor) in [(&f.token, 9_000_000, 0), (&f.loan, 0, 9_000_000)] {
            pool.queue_set_reserve(
                asset,
                &ReserveConfig {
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
                    supply_cap: 1_000_000 * ONE,
                    enabled: true,
                },
            );
            pool.set_reserve(asset);
        }
        pool.set_status(&0);
        let user = Address::generate(env);
        StellarAssetClient::new(env, &f.loan).mint(&f.admin, &(10_000 * ONE));
        StellarAssetClient::new(env, &f.token).mint(&user, &(1_000 * ONE));
        let p = Self { id, user, f };
        assert!(p.submit(&p.f.admin, SUPPLY, &p.f.loan, 10_000));
        assert!(p.submit(&p.user, SUPPLY_COLLATERAL, &p.f.token, 100));
        p
    }

    fn client(&self) -> BlendClient<'_> {
        BlendClient::new(&self.f.env, &self.id)
    }

    fn submit(&self, who: &Address, request_type: u32, asset: &Address, amount: i128) -> bool {
        let request = Request {
            request_type,
            address: asset.clone(),
            amount: amount * ONE,
        };
        self.client()
            .try_submit(who, who, who, &vec![&self.f.env, request])
            .is_ok()
    }

    pub(super) fn borrow(&self, amount: i128) -> bool {
        self.submit(&self.user, BORROW, &self.f.loan, amount)
    }

    pub(super) fn liquidate(&self) -> bool {
        let env = &self.f.env;
        let (bid, lot) = (
            vec![env, self.f.loan.clone()],
            vec![env, self.f.token.clone()],
        );
        match self
            .client()
            .try_new_auction(&0, &self.user, &bid, &lot, &100)
        {
            Ok(auction) => {
                let auction = auction.unwrap();
                assert!(auction.bid.get(self.f.loan.clone()).unwrap() > 0);
                assert!(auction.lot.get(self.f.token.clone()).unwrap() > 0);
                true
            }
            Err(_) => false,
        }
    }
}

#[test]
fn during_a_false_high_market_an_honest_loan_succeeds_and_an_oversized_one_fails() {
    let p = Pool::new();
    p.f.at(STEP, 10 * SCALE);
    // 100 tokens at 1.00, times 0.9 and 0.9, allow 81.
    assert!(!p.borrow(82));
    assert!(p.borrow(70));
    assert!(!p.borrow(12));
    assert!(!p.liquidate());
}

#[test]
fn a_true_lasting_fall_ends_in_a_liquidation_auction() {
    let p = Pool::new();
    assert!(p.borrow(70));
    p.f.hold(STEP, WAIT, 60 * CENT);
    assert!(!p.liquidate());
    assert!(!p.borrow(1));
    // Without a price a debt can still be repaid.
    assert!(p.submit(&p.user, REPAY, &p.f.loan, 1));
    p.f.at(STEP + WAIT, 60 * CENT);
    assert!(!p.borrow(1));
    assert!(p.liquidate());
}

#[test]
fn a_short_false_fall_liquidates_nobody() {
    let p = Pool::new();
    assert!(p.borrow(70));
    for elapsed in (STEP..=WAIT).step_by(STEP as usize) {
        p.f.at(elapsed, CENT);
        assert!(!p.liquidate());
    }
    p.f.at(WAIT + STEP, VALUE);
    assert!(!p.liquidate());
    p.f.at(WAIT + 2 * STEP, CENT);
    assert!(!p.liquidate());
    // Loans go on once the last low price has left the window.
    p.f.hold(WAIT + 3 * STEP, WAIT + 2 * STEP + WINDOW, VALUE);
    assert!(!p.borrow(5));
    p.f.at(WAIT + 3 * STEP + WINDOW, VALUE);
    assert!(p.borrow(5));
}

#[test]
fn a_deep_fall_after_a_shallow_one_lends_nothing_at_the_older_price() {
    let p = Pool::new();
    p.f.hold(STEP, WAIT, 95 * CENT);
    p.f.at(WAIT + STEP, 50 * CENT);
    // Tokens bought at 0.50 would pay 0.77 each at 0.95.
    assert!(!p.borrow(60));
}

#[test]
fn the_listed_token_cannot_be_borrowed() {
    let p = Pool::new();
    let lender = &p.f.admin;
    StellarAssetClient::new(&p.f.env, &p.f.token).mint(lender, &(1_000 * ONE));
    assert!(p.submit(lender, SUPPLY, &p.f.token, 1_000));
    assert!(!p.submit(&p.user, BORROW, &p.f.token, 1));
    assert!(p.borrow(1));
}
