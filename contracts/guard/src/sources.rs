use super::{Asset, Feed, PriceData, Source, DECIMALS};
use soroban_sdk::{contractclient, contracttype, BytesN, Env, String, Vec, I256, U256};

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

impl Source {
    pub(crate) fn has_contract_address(&self) -> bool {
        super::is_contract(match self {
            Source::Sep40(s) => &s.contract,
            Source::RedStone(s) => &s.contract,
            Source::Chainlink(s) => &s.contract,
        })
    }

    fn read(&self, env: &Env) -> Option<(i128, u64)> {
        // The host rejects an account before try_call can catch the error.
        if !self.has_contract_address() {
            return None;
        }
        let (price, ts, decimals) = match self {
            Source::Sep40(s) => {
                let client = OracleClient::new(env, &s.contract);
                let p = client.try_lastprice(&s.asset).ok()?.ok()??;
                (p.price, p.timestamp, client.try_decimals().ok()?.ok()?)
            }
            Source::RedStone(s) => {
                let p = OracleClient::new(env, &s.contract)
                    .try_read_price_data_for_feed(&s.feed_id)
                    .ok()?
                    .ok()?;
                (
                    i128::try_from(p.price.to_u128()?).ok()?,
                    p.write_timestamp / 1000,
                    8,
                )
            }
            Source::Chainlink(s) => {
                let p = OracleClient::new(env, &s.contract)
                    .try_latest_round(&s.data_id, &s.decimals)
                    .ok()?
                    .ok()?;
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

pub(crate) fn fresh(env: &Env, feeds: &Vec<Feed>, now: u64) -> Vec<i128> {
    let mut values = Vec::new(env);
    for feed in feeds {
        if let Some((price, ts)) = feed.source.read(env) {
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
