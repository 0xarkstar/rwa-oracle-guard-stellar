use crate::{Asset, Error, OracleKind, PerpSpec};
use soroban_sdk::{contractclient, contracttype, Env};

// Mirror the guard wire format without linking its exports into this Wasm.
#[contracttype]
#[derive(Clone)]
struct PriceData {
    price: i128,
    timestamp: u64,
}

#[contracttype]
#[derive(Clone, Copy, Eq, PartialEq)]
enum State {
    Normal,
    Caution,
    Halt,
}

#[contracttype]
#[derive(Clone)]
struct GuardReport {
    state: State,
    reasons: u32,
    price: i128,
    nav_usd: Option<i128>,
    median: Option<i128>,
    sources_fresh: u32,
    sources_total: u32,
    timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "OracleClient")]
trait Oracle {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn refresh(env: Env, asset: Asset) -> GuardReport;
}

pub fn mark(env: &Env, spec: &PerpSpec, closing: bool) -> Result<i128, Error> {
    let client = OracleClient::new(env, &spec.oracle);
    let price = if spec.oracle_kind == OracleKind::Guard {
        let report = client
            .try_refresh(&spec.asset)
            .ok()
            .and_then(Result::ok)
            .ok_or(Error::MissingPrice)?;
        if report.state == State::Halt || (!closing && report.state == State::Caution) {
            return Err(Error::OraclePaused);
        }
        report.price
    } else {
        client
            .try_lastprice(&spec.asset)
            .ok()
            .and_then(Result::ok)
            .flatten()
            .ok_or(Error::MissingPrice)?
            .price
    };
    (price > 0).then_some(price).ok_or(Error::MissingPrice)
}
