use crate::{Asset, Condition, Market, MarketSpec, OracleKind, Reason, Side};
use soroban_sdk::{contractclient, contracttype, Env};

// Mirror the wire types so the market Wasm does not link the guard's entry points.
#[contracttype]
#[derive(Clone)]
struct PriceData {
    price: i128,
    timestamp: u64,
}

#[contracttype]
#[derive(Clone, PartialEq)]
enum State {
    Normal,
    Caution,
    Halt,
}

#[contracttype]
#[derive(Clone)]
struct GuardRound {
    state: State,
    reasons: u32,
    price: i128,
    timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "OracleClient")]
trait Oracle {
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn resolution(env: Env) -> u32;
    fn round_at(env: Env, asset: Asset, timestamp: u64) -> Option<GuardRound>;
}

pub fn resolution(env: &Env, spec: &MarketSpec) -> Option<u64> {
    let resolution = OracleClient::new(env, &spec.oracle)
        .try_resolution()
        .ok()?
        .ok()?;
    (resolution > 0).then_some(u64::from(resolution))
}

fn fallback(client: &OracleClient, spec: &MarketSpec) -> Option<PriceData> {
    let latest = client.try_lastprice(&spec.asset).ok()?.ok()??;
    let resolution = client.try_resolution().ok()?.ok()?;
    (latest.timestamp.abs_diff(spec.expiry_ts) <= u64::from(resolution)).then_some(latest)
}

fn guard_price(client: &OracleClient, market: &Market, now: u64) -> Result<i128, Reason> {
    let spec = &market.spec;
    let resolution = market.resolution;
    let start = spec.expiry_ts - spec.expiry_ts % resolution;
    let mut reason = Reason::MissingPrice;
    let buckets = spec.settle_window_secs / resolution;
    for i in 0..buckets {
        let bucket = start + i * resolution;
        if bucket + resolution > now {
            break;
        }
        let round = client
            .try_round_at(&spec.asset, &bucket)
            .ok()
            .and_then(Result::ok)
            .ok_or(Reason::MissingStatus)?;
        if let Some(round) = round {
            if round.timestamp != bucket {
                return Err(Reason::WrongBucket);
            }
            if round.state == State::Normal {
                return Ok(round.price);
            }
            reason = Reason::Guard(round.reasons);
        }
    }
    Err(reason)
}

pub fn outcome(env: &Env, market: &Market) -> Result<(Side, i128), Reason> {
    let spec = &market.spec;
    let client = OracleClient::new(env, &spec.oracle);
    let price = match spec.oracle_kind {
        OracleKind::Sep40Only => {
            client
                .try_price(&spec.asset, &spec.expiry_ts)
                .ok()
                .and_then(Result::ok)
                .ok_or(Reason::MissingPrice)?
                .or_else(|| fallback(&client, spec))
                .ok_or(Reason::MissingPrice)?
                .price
        }
        OracleKind::Guard => guard_price(&client, market, env.ledger().timestamp())?,
    };
    let yes = match spec.condition {
        Condition::PriceAbove(limit) => price > limit,
        Condition::PriceBelow(limit) => price < limit,
    };
    Ok((if yes { Side::Yes } else { Side::No }, price))
}
