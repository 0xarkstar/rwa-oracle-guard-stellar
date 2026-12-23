//! One market feed beside the published value, with `min_sources` 1, on Blend's published pool code.
//! Like Reflector's, the feed repeats its last price with a new time while nobody trades, so `hold`
//! can stand for a single trade in a quiet market.
use super::pool::Pool;
use super::*;

const HOUR: u64 = 3_600;
const LONG_WAIT: u64 = 12 * HOUR;
const MIN_SOURCES: u32 = 1;

fn one_feed(c: &mut guard::AssetConfig) {
    c.sources = c.sources.slice(..1);
    c.thresholds.min_sources = MIN_SOURCES;
}

/// 100 tokens are supplied, which allow a loan of 81 at the value.
fn pool(wait: u64) -> Pool {
    Pool::waiting(wait, one_feed)
}

#[test]
fn a_false_high_price_gets_the_value_and_an_honest_loan() {
    for market in [107 * SCALE, 10 * SCALE] {
        let p = pool(WAIT);
        p.f.at(STEP, market);
        assert_eq!(p.f.price(), Some(VALUE));
        assert!(!p.borrow(82));
        assert!(p.borrow(70));
        assert!(!p.liquidate());
    }
}

#[test]
fn a_lasting_fall_is_served_and_liquidated_after_the_wait() {
    let p = pool(WAIT);
    assert!(p.borrow(70));
    p.f.hold(STEP, WAIT, 60 * CENT);
    assert_eq!((p.f.price(), p.f.since()), (None, Some(STEP)));
    assert!(!p.borrow(1));
    assert!(!p.liquidate());
    p.f.at(STEP + WAIT, 60 * CENT);
    assert_eq!(p.f.price(), Some(60 * CENT));
    assert!(!p.borrow(1));
    assert!(p.liquidate());
}

#[test]
fn a_silent_feed_gives_no_price_until_it_is_back() {
    let p = pool(WAIT);
    // The feed's age limit is 1,800 seconds.
    p.f.env.ledger().set_timestamp(START + 1_800);
    p.f.observe();
    assert_eq!(p.f.price(), Some(VALUE));
    p.f.env.ledger().set_timestamp(START + 1_801);
    p.f.set(&p.f.loan, [SCALE; 2]);
    p.f.observe();
    assert_eq!(p.f.price(), None);
    assert!(!p.borrow(1));
    assert!(!p.liquidate());
    // Silence alone starts no wait.
    p.f.at(HOUR, VALUE);
    assert_eq!(p.f.price(), Some(VALUE));
    assert!(p.borrow(1));
}

/// The weakness: no honest feed contradicts the false one.
#[test]
fn one_false_low_trade_that_stands_through_the_wait_liquidates_a_healthy_loan() {
    let p = pool(WAIT);
    assert!(p.borrow(70));
    p.f.hold(STEP, STEP + WAIT, 50 * CENT);
    assert_eq!(p.f.price(), Some(50 * CENT));
    assert!(p.liquidate());
}

/// The other side of it. A longer wait does not help here.
#[test]
fn a_false_high_price_that_stands_for_a_window_after_a_fall_gets_a_bad_loan() {
    for wait in [WAIT, LONG_WAIT] {
        let p = pool(wait);
        p.f.hold(STEP, STEP + wait, 60 * CENT);
        assert_eq!(p.f.price(), Some(60 * CENT));
        let lifted = 2 * STEP + wait;
        p.f.hold(lifted, lifted + WINDOW - STEP, VALUE);
        assert!(!p.borrow(70));
        p.f.at(lifted + WINDOW, VALUE);
        // 100 tokens are worth 60.
        assert!(p.borrow(70));
    }
}

#[test]
fn a_wait_of_twelve_hours_outlasts_one_false_low_trade_that_stands_for_ten() {
    let p = pool(LONG_WAIT);
    assert!(p.borrow(70));
    for elapsed in (STEP..=STEP + 10 * HOUR).step_by(STEP as usize) {
        p.f.at(elapsed, 50 * CENT);
        assert_eq!(p.f.price(), None);
        assert!(!p.liquidate());
    }
    // The next honest trade ends it, and loans go on one window later.
    let back = 2 * STEP + 10 * HOUR;
    p.f.hold(back, back + WINDOW, VALUE);
    assert_eq!((p.f.price(), p.f.since()), (Some(VALUE), None));
    assert!(!p.liquidate());
    assert!(p.borrow(1));
}

/// The market falls by `per_hour` of the starting price until it reaches `end`. Its price when a loan
/// of 70 on 100 tokens can first be liquidated as a whole, and when the wait began.
fn continuing_fall(wait: u64, per_hour: i128, end: i128) -> (i128, Option<u64>) {
    let p = pool(wait);
    assert!(p.borrow(70));
    for step in 1..=250 {
        let price = (VALUE - per_hour / 12 * step).max(end);
        p.f.at(step as u64 * STEP, price);
        if p.liquidate() {
            return (price, p.f.since());
        }
    }
    panic!("never");
}

#[test]
fn a_fall_that_goes_on_is_liquidated_only_if_it_is_slow_enough_for_the_wait() {
    // The market in cents, rounded down. Below 70 the lenders lose.
    for (wait, per_hour, cents) in [(WAIT, 8, 70), (LONG_WAIT, 2, 72), (LONG_WAIT, 3, 60)] {
        let (price, _) = continuing_fall(wait, per_hour * CENT, CENT);
        assert_eq!(price / CENT, cents);
    }
    // Too fast: the market falls by more than 10% within every window. There is no price until it
    // stops, wherever that is, although the wait began with the first low price and never again.
    for (wait, per_hour, first_low) in [(WAIT, 11, 4 * STEP), (LONG_WAIT, 5, 8 * STEP)] {
        for end in [35 * CENT, 20 * CENT] {
            let fall = continuing_fall(wait, per_hour * CENT, end);
            assert_eq!(fall, (end, Some(first_low)));
        }
    }
}
