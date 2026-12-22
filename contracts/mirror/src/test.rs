use crate::{Asset, Error, Mirror, MirrorClient, PriceData, TTL_TARGET, TTL_THRESHOLD, USTRY};
use soroban_sdk::{
    testutils::{storage::Instance, Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal, Symbol,
};

const NOW: u64 = 1_797_973_472;
const PRICE: i128 = 108_304_283_486_373;

fn new_env() -> Env {
    Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    })
}

fn setup(env: &Env) -> (MirrorClient<'_>, Address) {
    env.ledger().set_timestamp(NOW);
    let writer = Address::generate(env);
    let client = MirrorClient::new(env, &env.register(Mirror, (&writer,)));
    (client, writer)
}

fn data(price: i128, timestamp: u64) -> PriceData {
    PriceData { price, timestamp }
}

#[test]
fn serves_ustry_only_with_the_source_timestamp() {
    let env = new_env();
    let (client, writer) = setup(&env);
    env.mock_all_auths();
    let ustry = Asset::Other(USTRY);
    assert_eq!(client.lastprice(&ustry), None);
    client.set(&data(PRICE, NOW - 272));
    assert_eq!(client.lastprice(&ustry), Some(data(PRICE, NOW - 272)));
    assert_eq!(client.decimals(), 14);
    assert_eq!(client.writer(), writer);
    for other in [
        Asset::Other(Symbol::new(&env, "tUSTRY")),
        Asset::Stellar(writer),
    ] {
        assert_eq!(client.lastprice(&other), None);
    }
}

#[test]
fn only_the_writer_can_set_the_price() {
    let env = new_env();
    let (client, writer) = setup(&env);
    let value = data(PRICE, NOW);
    let set_as = |address: &Address| {
        client
            .mock_auths(&[MockAuth {
                address,
                invoke: &MockAuthInvoke {
                    contract: &client.address,
                    fn_name: "set",
                    args: (value.clone(),).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_set(&value)
            .is_ok()
    };
    assert!(!set_as(&Address::generate(&env)));
    assert_eq!(client.lastprice(&Asset::Other(USTRY)), None);
    assert!(set_as(&writer));
    assert_eq!(client.lastprice(&Asset::Other(USTRY)), Some(value.clone()));
}

#[test]
fn rejects_nonsense_and_keeps_the_stored_price() {
    let env = new_env();
    let (client, _) = setup(&env);
    env.mock_all_auths();
    client.set(&data(PRICE, NOW - 300));
    for (bad, error) in [
        (data(0, NOW), Error::InvalidPrice),
        (data(-1, NOW), Error::InvalidPrice),
        (data(PRICE, NOW + 1), Error::FutureTime),
        (data(PRICE, NOW - 301), Error::OlderTime),
    ] {
        assert_eq!(client.try_set(&bad), Err(Ok(error.into())));
        assert_eq!(
            client.lastprice(&Asset::Other(USTRY)),
            Some(data(PRICE, NOW - 300))
        );
    }
    // The same time with a corrected price, then the ledger's own time.
    client.set(&data(PRICE + 1, NOW - 300));
    client.set(&data(PRICE, NOW));
    assert_eq!(
        client.lastprice(&Asset::Other(USTRY)),
        Some(data(PRICE, NOW))
    );
}

#[test]
fn a_write_extends_the_life_of_the_feed() {
    let env = new_env();
    let (client, _) = setup(&env);
    env.mock_all_auths();
    let ttl = || env.as_contract(&client.address, || env.storage().instance().get_ttl());
    assert!(ttl() < TTL_THRESHOLD);
    client.set(&data(PRICE, NOW));
    assert_eq!(ttl(), TTL_TARGET);
}
