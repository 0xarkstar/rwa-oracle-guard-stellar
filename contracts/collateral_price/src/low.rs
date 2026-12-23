//! The memory of a fall: every lower price seen until a recovery has lasted a whole window.
use crate::{Asset, Config, Key, PriceData, Reading, BPS, RESOLUTION, TTL_TARGET, TTL_THRESHOLD};
use soroban_sdk::{contracttype, Env, Map, Vec};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Range {
    pub low: i128,
    pub high: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Low {
    /// When the wait began, 0 while it does not run, and the last low reading without a
    /// doubt, or the first of any kind.
    pub since: u64,
    pub clear: u64,
    /// When the recovery began, 0 if there is none, and its last reading.
    pub back: u64,
    pub seen: u64,
    /// The lowest price of the fall so far.
    pub floor: i128,
    /// The last price the guard served. A new one means that the market had recovered.
    pub usable: i128,
    /// The lower prices of the window per 300-second bucket.
    pub samples: Map<u64, Range>,
}

fn bucket(timestamp: u64) -> u64 {
    timestamp / u64::from(RESOLUTION)
}

pub(crate) fn load(env: &Env, asset: &Asset) -> Option<Low> {
    env.storage().persistent().get(&Key::Low(asset.clone()))
}

pub(crate) fn save(env: &Env, asset: &Asset, low: &Option<Low>) {
    let key = Key::Low(asset.clone());
    let store = env.storage().persistent();
    if let Some(low) = low {
        store.set(&key, low);
        store.extend_ttl(&key, TTL_THRESHOLD, TTL_TARGET);
    } else {
        store.remove(&key);
    }
}

/// The memory after this reading. Only a low reading opens it. Only a recovery ends it that was
/// seen for a whole window without a gap, with enough fresh feeds that agree: silence, too few
/// feeds, feeds that differ or a low reading start that window again. `rounds` are the prices in
/// the guard's history before the reading.
pub(crate) fn next(
    env: &Env,
    cfg: &Config,
    old: Option<Low>,
    rounds: Vec<PriceData>,
    r: &Reading,
) -> Option<Low> {
    let now = env.ledger().timestamp();
    if old.is_none() && !r.low {
        return None;
    }
    let mut low = old.unwrap_or_else(|| Low {
        since: 0,
        clear: now,
        back: 0,
        seen: 0,
        floor: i128::MAX,
        usable: r.usable,
        samples: Map::new(env),
    });
    // The guard goes on serving a price while a lower value waits. That is no recovery.
    if !r.written_down {
        // A halted round leaves no price, so one in the bucket of the last low reading is newer.
        let mut missed = 0;
        for p in rounds {
            if bucket(p.timestamp) >= bucket(low.clear) {
                low.sample(p.timestamp, p.price);
                missed += 1;
            }
        }
        // Two buckets back in the band end the wait, but not the memory.
        if missed > 1 {
            low.since = 0;
        }
        // Another refresh in the same bucket replaces such a round, but not this trace of it.
        if r.usable != low.usable {
            low.sample(now, r.usable);
        }
    }
    low.usable = r.usable;
    if let Some(price) = r.lower {
        low.sample(now, price);
    }
    if r.sure && !r.low && r.served.is_some() {
        if low.back == 0 || now - low.seen > cfg.max_gap_secs {
            low.back = now;
        }
        low.seen = now;
        if bucket(now) > bucket(low.back) {
            low.since = 0;
        }
        if now - low.back >= cfg.window_secs {
            return None;
        }
    } else {
        low.back = 0;
    }
    if r.low && r.clear {
        if low.since == 0 || now - low.clear > cfg.max_gap_secs {
            low.since = now;
        }
        low.clear = now;
    }
    let oldest = bucket(now - cfg.window_secs);
    while let Some(first) = low.samples.keys().first().filter(|b| *b < oldest) {
        low.samples.remove(first);
    }
    // The wait is as strict about gaps and feeds, and longer than the window.
    if r.low && r.clear && low.waited(now, cfg) {
        low.floor = low.samples.values().iter().map(|s| s.low).min()?;
    }
    Some(low)
}

impl Low {
    fn sample(&mut self, timestamp: u64, price: i128) {
        self.floor = self.floor.min(price);
        let key = bucket(timestamp);
        let seen = self.samples.get(key).unwrap_or(Range {
            low: price,
            high: price,
        });
        self.samples.set(
            key,
            Range {
                low: seen.low.min(price),
                high: seen.high.max(price),
            },
        );
    }

    fn waited(&self, now: u64, cfg: &Config) -> bool {
        self.since > 0 && now - self.since >= cfg.wait_secs
    }

    /// One odd sample in either direction gives no price until it has left the window.
    pub(crate) fn answer(&self, env: &Env, cfg: &Config, r: &Reading) -> Option<i128> {
        let highest = self.samples.values().iter().map(|s| s.high).max()?;
        let high = highest.max(r.served.unwrap_or(0));
        if self.floor < high - high / BPS * i128::from(cfg.max_drop_bps) {
            None
        } else if !r.low {
            r.served
        } else {
            (r.clear && self.waited(env.ledger().timestamp(), cfg)).then_some(highest.min(r.value))
        }
    }
}
