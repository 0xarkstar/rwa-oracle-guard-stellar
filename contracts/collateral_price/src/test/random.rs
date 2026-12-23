//! Random attacks with fixed seeds. The true price does not move, honest trades and the keeper
//! come and go, and an adversary writes false prices:
//! - `ONE_FEED`: into one feed as he likes for as long as he likes.
//! - `MOMENTS`: into both feeds, or one after the other, for one sample. The next one follows
//!   more than the longest gap after it was replaced or has expired. Samples closer together
//!   are a market that is lifted all the time, which nothing here can tell from a true one.
//!
//! It does not cover a second fall, honest feeds that trade apart from each other, more than two
//! feeds, or false moments closer together than that.
use super::*;

const ONE_FEED: u8 = 1;
const MOMENTS: u8 = 2;
const FRESH: u64 = 1_800;

struct Random(u64);

impl Random {
    /// SplitMix64.
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let z = (self.0 ^ (self.0 >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        let z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        (z ^ (z >> 31)) % n
    }

    fn pick<T: Copy>(&mut self, from: &[T]) -> T {
        from[self.below(from.len() as u64) as usize]
    }
}

struct Market {
    f: Fixture,
    now: u64,
    truth: i128,
    served: u32,
    log: std::string::String,
}

impl Market {
    fn wait(&mut self, secs: u64) {
        self.now += secs;
        self.f.env.ledger().set_timestamp(START + self.now);
    }

    fn write(&mut self, feed: usize, price: i128) {
        MockOracleClient::new(&self.f.env, &self.f.feeds[feed]).set_sep(
            &mocks::Asset::Stellar(self.f.token.clone()),
            &mocks::PriceData {
                price,
                timestamp: START + self.now,
            },
            &14,
        );
        self.log += &std::format!("{} feed {feed} = {}\n", self.now, price * 1_000 / SCALE);
    }

    /// Two feeds that agree can still be off by the guard's limit of 0.5%.
    fn check(&mut self, seed: u64) {
        let Some(price) = self.f.price() else { return };
        self.served += 1;
        let (low, high) = (self.truth * 8_955 / 10_000, self.truth * 10_000 / 8_955);
        let fair = price <= high && (self.truth < VALUE || price >= low);
        assert!(fair, "seed {seed}, {}: {price}\n{}", self.now, self.log);
    }

    fn observe(&mut self) {
        self.f.observe();
        self.log += &std::format!("{} observed\n", self.now);
    }
}

/// Returns how often there was a price.
fn attack(seed: u64, truth: i128, adversary: u8) -> u32 {
    let mut r = Random(seed);
    let mut m = Market {
        f: Fixture::new(),
        now: 0,
        truth,
        served: 0,
        log: std::string::String::new(),
    };
    // Observed once, or for the whole wait.
    for _ in 0..r.pick(&[1, 25]) {
        m.wait(STEP);
        (m.write(0, truth), m.write(1, truth));
        m.observe();
    }
    let owned = r.below(2) as usize;
    let honest = 1 - owned;
    // Prices around every limit, alone and as the median beside the true one.
    let lies = [
        VALUE,
        2 * VALUE - truth,
        2 * VALUE - truth + 2 * CENT,
        95 * CENT,
        969 * SCALE / 1_000,
        130 * CENT,
        10 * SCALE,
        truth * 1_004 / 1_000,
        truth * 110 / 100,
        truth * 113 / 100,
        truth * 92 / 100,
        truth / 2,
        CENT,
    ];
    let mut held = None;
    let (mut trading, mut keeper) = (true, true);
    // Until when the honest feed shows a lie.
    let mut lie_ends = 0;
    for _ in 0..50 {
        if r.below(16) == 0 {
            trading = !trading;
        }
        if r.below(8) == 0 {
            keeper = !keeper;
        }
        if r.below(20) == 0 {
            held = (r.below(5) > 0).then(|| r.pick(&lies));
        }
        m.wait(if r.below(4) > 0 {
            STEP
        } else {
            r.pick(&[5, 60, 299, 600, 900, 901, 1_800, 2_700, 3_300])
        });
        if trading {
            m.write(honest, truth);
            m.write(owned, truth);
            lie_ends = lie_ends.min(m.now);
        }
        if adversary & ONE_FEED != 0 {
            if let Some(lie) = held {
                m.write(owned, lie);
            }
        }
        if adversary & MOMENTS != 0 && r.below(4) == 0 && m.now > lie_ends + GAP {
            let lie = r.pick(&lies);
            m.write(owned, lie);
            if r.below(2) == 0 {
                m.check(seed);
                m.observe();
                m.wait(5);
            }
            m.write(honest, lie);
            lie_ends = m.now + FRESH;
        }
        m.check(seed);
        if keeper || r.below(4) == 0 {
            m.observe();
            m.check(seed);
        }
    }
    m.served
}

const SEEDS: u64 = 8;

fn after_a_fall(adversary: u8) {
    let served: u32 = (0..SEEDS)
        .map(|seed| {
            let truth = [30, 60, 60, 85][seed as usize % 4] * CENT;
            attack(seed, truth, adversary)
        })
        .sum();
    // Never answering would be no protection.
    assert!(served > 0);
}

#[test]
fn one_false_feed_after_a_fall_never_gets_a_high_price() {
    after_a_fall(ONE_FEED);
}

#[test]
fn false_moments_after_a_fall_never_get_a_high_price() {
    after_a_fall(MOMENTS);
}

#[test]
fn both_after_a_fall_never_get_a_high_price() {
    after_a_fall(ONE_FEED | MOMENTS);
}

#[test]
fn a_good_market_never_gets_a_low_price() {
    let served: u32 = (0..SEEDS)
        .map(|seed| attack(seed, VALUE, ONE_FEED | MOMENTS))
        .sum();
    assert!(served > 0);
}
