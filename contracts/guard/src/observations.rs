use super::*;
use soroban_sdk::Map;

#[contracttype]
#[derive(Clone)]
struct Votes {
    timestamps: Map<Address, u64>,
    batch: Map<Address, PriceData>,
}

pub(super) fn submit(
    env: &Env,
    asset: &Asset,
    cfg: &NavConfig,
    publisher: Address,
    nav: i128,
    ts: u64,
) {
    let now = env.ledger().timestamp();
    let store = env.storage().persistent();
    let key = Key::Votes(asset.clone());
    let mut votes: Votes = store.get(&key).unwrap_or_else(|| Votes {
        timestamps: Map::new(env),
        batch: Map::new(env),
    });
    if !cfg.publishers.contains(&publisher)
        || nav <= 0
        || ts > now
        || now - ts > cfg.max_age_secs
        || votes
            .timestamps
            .get(publisher.clone())
            .is_some_and(|last| ts <= last)
    {
        panic_with_error!(env, Error::InvalidData);
    }
    publisher.require_auth();
    votes.timestamps.set(publisher.clone(), ts);
    votes.batch.set(
        publisher,
        PriceData {
            price: nav,
            timestamp: ts,
        },
    );
    let mut prices = Vec::new(env);
    let mut oldest = now;
    for p in votes.batch.values() {
        if now - p.timestamp <= cfg.max_age_secs {
            prices.insert(prices.binary_search(p.price).unwrap_or_else(|i| i), p.price);
            oldest = oldest.min(p.timestamp);
        }
    }
    if prices.len() >= cfg.nav_quorum {
        // A vote cannot be paired with arbitrarily many subsequent submissions.
        votes.batch = Map::new(env);
        let disagree = Key::NavDisagree(asset.clone());
        let (low, high) = (prices.first().unwrap(), prices.last().unwrap());
        if evaluate::deviates(high, low, cfg.nav_agree_bps) {
            // One key cannot steer a median it disagrees with: adopt nothing.
            store.set(&disagree, &now);
        } else {
            store.remove(&disagree);
            let candidate = PriceData {
                price: sources::median(&prices).unwrap(),
                timestamp: oldest,
            };
            let pending = Key::PendingNav(asset.clone());
            if within_bound(env, asset, cfg, candidate.price) {
                let accepted = AcceptedNav {
                    price: candidate.price,
                    timestamp: oldest,
                    low,
                    high,
                };
                store.set(&Key::Nav(asset.clone()), &accepted);
                store.remove(&pending);
            } else {
                store.set(&pending, &candidate);
            }
        }
    }
    store.set(&key, &votes);
}

// Keep checkpoints separate from SEP-40 history. Even a submission every
// ledger cannot evict the anchor. Binary search avoids scanning a busy day.
fn within_bound(env: &Env, asset: &Asset, cfg: &NavConfig, price: i128) -> bool {
    let store = env.storage().persistent();
    let now = env.ledger().timestamp();
    let point = PriceData {
        price,
        timestamp: now,
    };
    let key = Key::Count(asset.clone());
    let count: u64 = store.get(&key).unwrap_or(0);
    let checkpoint = |i| Key::Checkpoint(asset.clone(), i % (WINDOW + 2));
    let read = |i| store.get::<_, PriceData>(&checkpoint(i)).unwrap();
    if count > 0 {
        // At most one checkpoint per second after the initial baseline.
        let mut lo = count.saturating_sub(WINDOW + 2);
        let mut hi = count;
        while hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            if read(mid).timestamp <= now.saturating_sub(WINDOW) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let last = read(count - 1);
        if evaluate::jumped(&point, &read(lo), cfg) || evaluate::jumped(&point, &last, cfg) {
            return false;
        }
        if count > 1 && last.timestamp == now {
            store.set(&checkpoint(count - 1), &point);
            return true;
        }
    }
    let entry = checkpoint(count);
    store.set(&entry, &point);
    extend_ttl(env, &[entry]);
    store.set(&key, &(count + 1));
    true
}

pub(super) fn post(
    env: &Env,
    asset: &Asset,
    cfg: &AssetConfig,
    attester: Address,
    snapshot: &MarketSnapshot,
) {
    let key = Key::Snapshot(asset.clone());
    let store = env.storage().persistent();
    let mut data: Map<Address, MarketSnapshot> = store.get(&key).unwrap_or_else(|| Map::new(env));
    if !cfg.attesters.contains(&attester)
        || snapshot.ts > env.ledger().timestamp()
        || snapshot.volume_24h_usd < 0
        || snapshot.depth_usd < 0
        || data
            .get(attester.clone())
            .is_some_and(|last| last.ts > snapshot.ts)
    {
        panic_with_error!(env, Error::InvalidData);
    }
    attester.require_auth();
    data.set(attester, snapshot.clone());
    store.set(&key, &data);
}

pub(super) fn snapshot(env: &Env, asset: &Asset, cfg: &AssetConfig) -> Option<MarketSnapshot> {
    let data: Map<Address, MarketSnapshot> = env
        .storage()
        .persistent()
        .get(&Key::Snapshot(asset.clone()))?;
    let mut minimum: Option<MarketSnapshot> = None;
    let mut count = 0;
    for address in &cfg.attesters {
        if let Some(s) = data.get(address) {
            if env.ledger().timestamp() - s.ts > cfg.thresholds.snapshot_max_age_secs {
                continue;
            }
            count += 1;
            if let Some(m) = &mut minimum {
                m.volume_24h_usd = m.volume_24h_usd.min(s.volume_24h_usd);
                m.trades_24h = m.trades_24h.min(s.trades_24h);
                m.depth_usd = m.depth_usd.min(s.depth_usd);
                m.unique_traders_24h = m.unique_traders_24h.min(s.unique_traders_24h);
                m.ts = m.ts.min(s.ts);
            } else {
                minimum = Some(s);
            }
        }
    }
    if count < cfg.min_attesters {
        None
    } else {
        minimum
    }
}
