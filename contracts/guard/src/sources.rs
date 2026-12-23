use super::{Asset, Feed, PriceData, Source, DECIMALS};
use soroban_sdk::{
    contractclient, contracttype, token::TokenClient, xdr::ScErrorType, BytesN, Env, Error,
    InvokeError, String, Vec, I256, U256,
};

/// The XDR of `Asset::Native`.
const NATIVE: [u8; 4] = [0; 4];

#[contracttype]
#[derive(Clone)]
struct RedStonePrice {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

#[contracttype]
#[derive(Clone)]
struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "OracleClient")]
trait Oracle {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
    fn read_price_data_for_feed(env: Env, feed_id: String) -> RedStonePrice;
    fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> Round;
}

/// What came back from the calls of one evaluation.
///
/// A caller that uses up the host's 100 nested calls makes every call from here fail, and to the
/// guard that looks like a contract that is gone. All calls start from the same depth, so one
/// answer shows that there was room for the others.
#[derive(Default)]
pub(crate) struct Calls {
    answered: bool,
    failed: bool,
}

impl Calls {
    /// The value of a call. A contract's own error code is an answer too, as the contract ran.
    pub(crate) fn value<T, E>(
        &mut self,
        result: Result<Result<T, E>, Result<Error, InvokeError>>,
    ) -> Option<T> {
        match &result {
            Err(Ok(error)) if !error.is_type(ScErrorType::Contract) => self.failed = true,
            Err(Err(InvokeError::Abort)) => self.failed = true,
            _ => self.answered = true,
        }
        result.ok()?.ok()
    }

    /// Fails the whole call if nothing could be reached. The contract of the native asset is
    /// part of the host, always answers and calls nothing.
    pub(crate) fn require_room(&self, env: &Env) {
        if self.failed && !self.answered {
            let native = env.deployer().with_stellar_asset(NATIVE).deployed_address();
            TokenClient::new(env, &native).decimals();
        }
    }
}

impl Source {
    pub(crate) fn has_contract_address(&self) -> bool {
        super::is_contract(match self {
            Source::Sep40(s) => &s.contract,
            Source::RedStone(s) => &s.contract,
            Source::Chainlink(s) => &s.contract,
        })
    }

    fn read(&self, env: &Env, calls: &mut Calls) -> Option<(i128, u64)> {
        // The host rejects an account before try_call can catch the error.
        if !self.has_contract_address() {
            return None;
        }
        let (price, ts, decimals) = match self {
            Source::Sep40(s) => {
                let client = OracleClient::new(env, &s.contract);
                let p = calls.value(client.try_lastprice(&s.asset))??;
                (p.price, p.timestamp, calls.value(client.try_decimals())?)
            }
            Source::RedStone(s) => {
                let p = calls.value(
                    OracleClient::new(env, &s.contract).try_read_price_data_for_feed(&s.feed_id),
                )?;
                (
                    i128::try_from(p.price.to_u128()?).ok()?,
                    p.write_timestamp / 1000,
                    8,
                )
            }
            Source::Chainlink(s) => {
                let p = calls.value(
                    OracleClient::new(env, &s.contract).try_latest_round(&s.data_id, &s.decimals),
                )?;
                (p.answer.to_i128()?, p.timestamp, s.decimals)
            }
        };
        let factor = 10i128.checked_pow(decimals.abs_diff(DECIMALS))?;
        let scaled = if decimals > DECIMALS {
            price / factor
        } else {
            price.checked_mul(factor)?
        };
        (scaled > 0).then_some((scaled, ts))
    }
}

pub(crate) fn fresh(env: &Env, feeds: &Vec<Feed>, now: u64, calls: &mut Calls) -> Vec<i128> {
    let mut values = Vec::new(env);
    for feed in feeds {
        if let Some((price, ts)) = feed.source.read(env, calls) {
            if ts <= now && now - ts <= feed.max_age_secs {
                let index = values.binary_search(price).unwrap_or_else(|i| i);
                values.insert(index, price);
            }
        }
    }
    values
}

pub(crate) fn median(values: &Vec<i128>) -> Option<i128> {
    let n = values.len();
    let high = values.get(n / 2)?;
    let low = values.get_unchecked((n - 1) / 2);
    Some(low + (high - low) / 2)
}
