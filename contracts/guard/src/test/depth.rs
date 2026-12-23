//! Callers that leave the guard no room to call its feeds or its token.
extern crate std;

use super::*;
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contracterror,
    crypto::Hash,
    xdr, IntoVal, Val,
};

/// The host runs 100 contracts inside each other. Behind this many callers the guard is the
/// last one and its calls fail.
const TOO_DEEP: u32 = 99;

/// Passes a call on to the next forwarder, and the last one to `to`.
#[contract]
struct Forwarder;
#[contractimpl]
impl Forwarder {
    pub fn __constructor(env: Env, next: Option<Address>) {
        env.storage().instance().set(&0, &next);
    }

    pub fn go(env: Env, to: Address, f: Symbol, args: Vec<Val>) -> Val {
        match env.storage().instance().get(&0).unwrap() {
            Some(next) => {
                env.invoke_contract(&next, &symbol_short!("go"), (to, f, args).into_val(&env))
            }
            None => env.invoke_contract(&to, &f, args),
        }
    }
}

/// A feed that is there and answers nothing.
#[contract]
struct Trapping;
#[contractimpl]
impl Trapping {
    pub fn lastprice(_env: Env, _asset: Asset) -> Option<PriceData> {
        panic!()
    }
}

pub(super) fn native_asset(env: &Env) {
    env.deployer().with_stellar_asset([0u8; 4]).deploy();
}

fn red(f: &Fixture) -> Feed {
    Feed {
        source: Source::RedStone(RedStone {
            contract: f.oracle.clone(),
            feed_id: String::from_str(&f.env, "CETES"),
        }),
        max_age_secs: DAY,
    }
}

fn chain(f: &Fixture) -> Feed {
    Feed {
        source: Source::Chainlink(Chainlink {
            contract: f.oracle.clone(),
            data_id: BytesN::from_array(&f.env, &[3; 32]),
            decimals: 18,
        }),
        max_age_secs: DAY,
    }
}

fn with_sources(f: &mut Fixture, sources: Vec<Feed>) {
    f.cfg.sources = sources;
    f.configure();
}

fn ready() -> Fixture {
    let f = Fixture::ready();
    native_asset(&f.env);
    f.red(PAR);
    f.chain(PAR);
    f
}

/// A hundred contracts inside each other need more stack than a test thread has.
fn on_a_large_stack(test: fn()) {
    let thread = std::thread::Builder::new().stack_size(256 << 20);
    thread.spawn(test).unwrap().join().unwrap();
}

/// Calls the guard through the forwarder `first`.
fn call(f: &Fixture, first: &Address, name: &str) -> Option<GuardReport> {
    let args: Vec<Val> = vec![&f.env, f.asset.into_val(&f.env)];
    f.env.cost_estimate().budget().reset_unlimited();
    f.env
        .try_invoke_contract::<GuardReport, soroban_sdk::Error>(
            first,
            &symbol_short!("go"),
            (f.guard.clone(), Symbol::new(&f.env, name), args).into_val(&f.env),
        )
        .ok()
        .map(|report| report.unwrap())
}

/// From every depth the guard gives the report it gives a direct caller, or the call fails.
fn same_report_or_none(f: &Fixture, state: State, reasons: u32) {
    let direct = f.client().refresh(&f.asset);
    assert_eq!((direct.state, direct.reasons), (state, reasons));
    f.env.cost_estimate().disable_resource_limits();
    let mut first = None;
    for depth in 1..=TOO_DEEP {
        first = Some(f.env.register(Forwarder, (first,)));
        if depth < 90 {
            continue;
        }
        for name in ["evaluate", "refresh"] {
            let report = call(f, first.as_ref().unwrap(), name);
            let expected = (depth < TOO_DEEP).then(|| direct.clone());
            assert_eq!(report, expected, "{name} at depth {depth}");
            assert_eq!(f.client().status(&f.asset), direct, "{name} at {depth}");
        }
    }
}

// The mock answers without a second call. Chainlink's real feed asks another contract, so there
// one caller less is enough to make it look dead: see the limit in contracts/README.md.
#[test]
fn deep_caller_cannot_make_a_live_feed_look_dead() {
    on_a_large_stack(|| {
        let mut f = ready();
        let sep40 = sep(&f.oracle, symbol_short!("RWA"), DAY);
        let (red, chain) = (red(&f), chain(&f));
        for sources in [
            vec![&f.env, sep40.clone()],
            vec![&f.env, red.clone()],
            vec![&f.env, chain.clone()],
            vec![&f.env, sep40, red, chain],
        ] {
            with_sources(&mut f, sources);
            same_report_or_none(&f, State::Normal, 0);
        }
    });
}

#[test]
fn dead_feed_beside_a_live_one_counts_as_missing() {
    on_a_large_stack(|| {
        let mut f = ready();
        f.cfg.thresholds.min_sources = 2;
        let live = sep(&f.oracle, symbol_short!("RWA"), DAY);
        for dead in [f.env.register(Trapping, ()), Address::generate(&f.env)] {
            let dead = sep(&dead, symbol_short!("X"), DAY);
            for sources in [
                vec![&f.env, live.clone(), dead.clone()],
                vec![&f.env, dead, live.clone()],
            ] {
                with_sources(&mut f, sources);
                same_report_or_none(&f, State::Caution, SOURCES_LOW);
            }
        }
    });
}

#[test]
fn dead_feeds_halt() {
    on_a_large_stack(|| {
        let mut f = ready();
        let trapping = f.env.register(Trapping, ());
        let absent = Address::generate(&f.env);
        let halt = NO_SOURCES | FALLBACK_PRICE;
        let sources = vec![
            &f.env,
            sep(&trapping, symbol_short!("X"), DAY),
            sep(&absent, symbol_short!("X"), DAY),
        ];
        with_sources(&mut f, sources);
        same_report_or_none(&f, State::Halt, halt);
        assert_eq!(f.client().lastprice(&f.asset), None);
    });
}

#[test]
fn a_feed_that_answers_without_a_price_needs_no_other_contract() {
    // The contract of the native asset is not there.
    let mut f = Fixture::ready();
    let halt = NO_SOURCES | FALLBACK_PRICE;
    // The mock's own error, its None, and beside it a feed that traps.
    let red = red(&f);
    let sources = vec![&f.env, red];
    with_sources(&mut f, sources);
    assert_eq!(f.client().refresh(&f.asset).reasons, halt);
    let sources = vec![
        &f.env,
        sep(&f.env.register(Trapping, ()), symbol_short!("X"), DAY),
        sep(&f.oracle, symbol_short!("NONE"), DAY),
    ];
    with_sources(&mut f, sources);
    assert_eq!(f.client().refresh(&f.asset).reasons, halt);
}

#[test]
fn deep_caller_cannot_make_the_fx_rate_look_dead() {
    on_a_large_stack(|| {
        let mut f = ready();
        f.feed(symbol_short!("MXN"), SCALE, NOW);
        f.cfg.fx = vec![&f.env, sep(&f.oracle, symbol_short!("MXN"), DAY)];
        f.cfg.nav.as_mut().unwrap().quote = Quote::Fx;
        f.configure();
        f.env.ledger().set_timestamp(NOW + 1);
        f.client()
            .publish_nav(&f.asset, &f.publisher(), &PAR, &(NOW + 1));
        same_report_or_none(&f, State::Normal, 0);
    });
}

fn watch_a_holder(f: &mut Fixture) -> Address {
    let token = f
        .env
        .register_stellar_asset_contract_v2(f.admin.clone())
        .address();
    f.cfg.token = Some(token.clone());
    f.cfg.watch_holders = vec![&f.env, Address::generate(&f.env)];
    f.configure();
    token
}

#[test]
fn deep_caller_cannot_make_a_holder_look_frozen() {
    on_a_large_stack(|| {
        let mut f = ready();
        watch_a_holder(&mut f);
        same_report_or_none(&f, State::Normal, 0);
    });
}

#[contracterror]
#[derive(Copy, Clone)]
enum WalletError {
    Refused = 1,
}

/// A wallet that has the guard refreshed while it is asked for its signature.
#[contract]
struct Wallet;
#[contractimpl]
impl Wallet {
    pub fn __constructor(env: Env, guard: Address, asset: Asset) {
        env.storage().instance().set(&0, &(guard, asset));
    }
}
#[contractimpl]
impl CustomAccountInterface for Wallet {
    type Signature = Val;
    type Error = WalletError;
    fn __check_auth(
        env: Env,
        _payload: Hash<32>,
        _signature: Val,
        _contexts: Vec<Context>,
    ) -> Result<(), WalletError> {
        let (guard, asset): (Address, Asset) = env.storage().instance().get(&0).unwrap();
        GuardClient::new(&env, &guard).refresh(&asset);
        Ok(())
    }
}

#[test]
fn transfer_of_the_token_cannot_make_a_holder_look_frozen() {
    let mut f = ready();
    let token = watch_a_holder(&mut f);
    let wallet = f.env.register(Wallet, (&f.guard, &f.asset));
    let client = StellarAssetClient::new(&f.env, &token);
    client.mint(&wallet, &100);
    let before = f.client().refresh(&f.asset);
    assert_eq!(before.state, State::Normal);

    // The token is still running when the guard asks it about the holder.
    let to = Address::generate(&f.env);
    let args: Vec<Val> = (&wallet, &to, 1i128).into_val(&f.env);
    let entry = xdr::SorobanAuthorizationEntry {
        credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
            address: (&wallet).into(),
            nonce: 1,
            signature_expiration_ledger: 100,
            signature: xdr::ScVal::Void,
        }),
        root_invocation: xdr::SorobanAuthorizedInvocation {
            function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
                contract_address: (&token).into(),
                function_name: "transfer".try_into().unwrap(),
                args: xdr::ScVec::try_from(args).unwrap().0,
            }),
            sub_invocations: Default::default(),
        },
    };
    f.env.set_auths(&[entry]);
    let sent = client.try_transfer(&wallet, &to, &1);
    assert_eq!(f.client().status(&f.asset), before);
    assert!(sent.is_err());
}
