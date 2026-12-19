use crate::{Asset, CallSpec, OracleKind, Series};
use soroban_sdk::{contractclient, contracttype, Env};

// Mirror the wire types without linking guard entry points into the Wasm.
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
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
    fn round_at(env: Env, asset: Asset, timestamp: u64) -> Option<GuardRound>;
}

pub fn metadata(env: &Env, spec: &CallSpec) -> Option<(u64, u32)> {
    let client = OracleClient::new(env, &spec.oracle);
    let resolution = client.try_resolution().ok()?.ok()?;
    let decimals = client.try_decimals().ok()?.ok()?;
    (resolution > 0).then_some((u64::from(resolution), decimals))
}

// Only a successful scan with no match can void a series at the deadline.
pub fn settlement_price(env: &Env, series: &Series) -> Result<Option<i128>, ()> {
    let spec = &series.spec;
    let client = OracleClient::new(env, &spec.oracle);
    if spec.oracle_kind == OracleKind::Sep40Only {
        let data = client
            .try_price(&spec.asset, &spec.expiry_ts)
            .ok()
            .and_then(Result::ok)
            .ok_or(())?;
        return Ok(data.filter(|p| p.price > 0).map(|p| p.price));
    }

    // As in prediction_market, only complete buckets count. A failed read
    // cannot be skipped because it might hide the first NORMAL round.
    let now = env.ledger().timestamp();
    for i in 0..spec.settle_window_secs / series.resolution {
        let bucket = series.expiry_bucket() + i * series.resolution;
        if bucket + series.resolution > now {
            break;
        }
        let round = client
            .try_round_at(&spec.asset, &bucket)
            .ok()
            .and_then(Result::ok)
            .ok_or(())?;
        if let Some(round) = round {
            if round.timestamp != bucket {
                return Err(());
            }
            if round.state == State::Normal {
                if round.price <= 0 {
                    return Err(());
                }
                return Ok(Some(round.price));
            }
        }
    }
    Ok(None)
}
