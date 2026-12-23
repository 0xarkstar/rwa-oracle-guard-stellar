//! Attacks from two reviews, on Blend's published pool code. The tokens are worth `TRUE`
//! after the fall, so a loan of 62 against 100 of them would be a loss.
use super::pool::Pool;
use super::*;

const HOUR: u64 = 3_600;
const TRUE: i128 = 60 * CENT;
/// How long the feeds serve one sample.
const FRESH: u64 = 1_800;

/// One sample at `from` that no trade replaces while it is fresh. The true price follows.
/// Checks every bucket until the memory of it is gone.
fn one_moment(p: &Pool, from: u64, sample: i128, truth: i128, check: impl Fn(u64)) {
    p.f.market(from, [sample; 2]);
    for elapsed in (from..=from + FRESH + WINDOW + 2 * STEP).step_by(STEP as usize) {
        p.f.env.ledger().set_timestamp(START + elapsed);
        if elapsed > from + FRESH {
            p.f.market(elapsed, [truth; 2]);
        } else {
            // The loan token's price stays fresh.
            p.f.set(&p.f.loan, [SCALE; 2]);
        }
        check(elapsed);
        p.f.observe();
        check(elapsed);
    }
}

#[test]
fn one_false_high_sample_after_a_fall_gets_no_loan() {
    for sample in [66 * CENT, 77 * CENT, 10 * SCALE] {
        // After the whole wait, and after a single low observation.
        for fallen in [STEP + WAIT, STEP] {
            let p = Pool::new();
            p.f.hold(STEP, fallen, TRUE);
            one_moment(&p, fallen + 60, sample, TRUE, |at| {
                assert!(!p.borrow(60), "{sample} {fallen} {at}");
            });
        }
    }
}

#[test]
fn silence_after_a_fall_does_not_make_one_false_high_sample_count() {
    for observed in [false, true] {
        let p = Pool::new();
        p.f.at(STEP, TRUE);
        // The keeper stops, or it goes on while the feeds have no sample.
        if observed {
            for elapsed in (STEP + FRESH + STEP..6 * HOUR).step_by(STEP as usize) {
                p.f.env.ledger().set_timestamp(START + elapsed);
                p.f.observe();
            }
        }
        for sample in [96 * CENT, VALUE, 10 * SCALE] {
            p.f.market(7 * HOUR, [sample; 2]);
            assert!(!p.borrow(60));
        }
        one_moment(&p, 7 * HOUR, VALUE, TRUE, |at| {
            assert!(!p.borrow(60), "{at}");
        });
    }
}

/// The contract itself answers 0.60.
fn fallen() -> (Pool, u64) {
    let p = Pool::new();
    p.f.hold(STEP, STEP + WAIT, TRUE);
    assert_eq!(p.f.price(), Some(TRUE));
    (p, STEP + WAIT)
}

#[test]
fn a_pump_that_reaches_the_feeds_one_after_the_other_gets_no_loan() {
    for silent in [600, WINDOW, 3_300, 3_600] {
        let (p, t) = fallen();
        p.f.market(t + silent, [130 * CENT, TRUE]);
        p.f.observe();
        p.f.market(t + silent + 5, [130 * CENT; 2]);
        assert!(!p.borrow(60), "{silent}");
    }
}

#[test]
fn a_shallow_low_sample_does_not_hide_the_fall() {
    for dry in [WINDOW, 4_800, 5_400] {
        let (p, t) = fallen();
        // The keeper goes on, but nobody trades.
        for elapsed in (STEP..dry).step_by(STEP as usize) {
            p.f.env.ledger().set_timestamp(START + t + elapsed);
            p.f.observe();
        }
        p.f.at(t + dry, 95 * CENT);
        p.f.market(t + dry + STEP, [VALUE; 2]);
        assert!(!p.borrow(60), "{dry}");
    }
}

#[test]
fn two_false_samples_a_window_apart_are_no_recovery() {
    for observed in [false, true] {
        let (p, t) = fallen();
        let first = t + STEP;
        p.f.at(first, 10 * SCALE);
        for elapsed in (STEP..WINDOW).step_by(STEP as usize) {
            p.f.env.ledger().set_timestamp(START + first + elapsed);
            if observed {
                p.f.observe();
            }
        }
        p.f.market(first + WINDOW, [10 * SCALE; 2]);
        assert!(!p.borrow(60));
    }
}

#[test]
fn one_false_feed_for_a_whole_window_is_no_recovery() {
    // The median is 1.00 all the time, or only when the honest feed is lifted too.
    for (lie, lifted) in [(140 * CENT, TRUE), (150 * CENT, 150 * CENT)] {
        let (p, t) = fallen();
        for elapsed in (STEP..=STEP + WINDOW).step_by(STEP as usize) {
            let edge = elapsed == STEP || elapsed == STEP + WINDOW;
            p.f.market(t + elapsed, [lie, if edge { lifted } else { TRUE }]);
            p.f.observe();
            assert!(!p.borrow(60), "{elapsed}");
        }
    }
}

#[test]
fn one_false_feed_beside_a_silent_one_is_no_recovery() {
    let (p, t) = fallen();
    // The honest feed has its last trade in it for 1,800 seconds, then nothing.
    for elapsed in (STEP..=FRESH + 2 * WINDOW).step_by(STEP as usize) {
        p.f.env.ledger().set_timestamp(START + t + elapsed);
        MockOracleClient::new(&p.f.env, &p.f.feeds[0]).set_sep(
            &mocks::Asset::Stellar(p.f.token.clone()),
            &mocks::PriceData {
                price: VALUE,
                timestamp: START + t + elapsed,
            },
            &14,
        );
        p.f.set(&p.f.loan, [SCALE; 2]);
        p.f.observe();
        assert!(!p.borrow(60), "{elapsed}");
    }
}

#[test]
fn a_dead_third_feed_stops_neither_liquidation_nor_recovery() {
    let p = Pool::with(|c| {
        let dead = guard::Feed {
            source: guard::Source::Sep40(guard::Sep40 {
                contract: c.issuer.clone(),
                asset: guard::Asset::Other(symbol_short!("DEAD")),
            }),
            max_age_secs: FRESH,
        };
        c.sources.push_back(dead);
    });
    assert!(p.borrow(70));
    p.f.hold(STEP, STEP + WAIT, TRUE);
    let report = p.f.guard().evaluate(&p.f.asset());
    assert_eq!((report.sources_fresh, report.sources_total), (2, 3));
    assert!(p.liquidate());
    let back = 2 * STEP + WAIT;
    p.f.hold(back, back + WINDOW - STEP, VALUE);
    assert_eq!(p.f.price(), None);
    p.f.at(back + WINDOW, VALUE);
    assert_eq!(p.f.price(), Some(VALUE));
}

#[test]
fn one_false_low_sample_liquidates_nobody() {
    for sample in [1, 30 * CENT, 85 * CENT, 96 * CENT] {
        let p = Pool::new();
        assert!(p.borrow(70));
        one_moment(&p, STEP, sample, VALUE, |at| {
            assert!(!p.liquidate(), "{sample} {at}");
        });
        // Its price: no loans until the memory is gone, unless it was near the value.
        assert_eq!(p.f.price(), Some(VALUE));
        assert!(p.borrow(5));
    }
    // During a true fall that a borrower at 0.60 still survives.
    let p = Pool::new();
    assert!(p.borrow(45));
    p.f.hold(STEP, STEP + WAIT, TRUE);
    assert!(!p.liquidate());
    one_moment(&p, STEP + WAIT + 60, 30 * CENT, TRUE, |at| {
        assert!(!p.liquidate(), "{at}");
    });
    assert_eq!(p.f.price(), Some(TRUE));
}

#[test]
fn a_recovery_that_a_second_refresh_replaced_is_seen() {
    let p = Pool::new();
    assert!(p.borrow(70));
    p.f.at(STEP, TRUE);
    for elapsed in (2 * STEP..=STEP + 2 * WAIT).step_by(STEP as usize) {
        // A keeper only refreshes the guard. The market moves a little, as real ones do.
        p.f.market(elapsed, [VALUE - i128::from(elapsed); 2]);
        p.f.guard().refresh(&p.f.asset());
        // Low for one moment of the same bucket.
        p.f.market(elapsed + 1, [TRUE; 2]);
        p.f.guard().refresh(&p.f.asset());
        assert!(!p.liquidate());
        p.f.observe();
        assert!(!p.liquidate());
    }
}

#[test]
fn one_feed_held_low_and_the_other_now_and_then_liquidate_nobody() {
    let p = Pool::new();
    assert!(p.borrow(70));
    for bucket in 1..=50 {
        let other = if bucket % 3 == 1 { TRUE } else { VALUE };
        p.f.market(bucket * STEP, [TRUE, other]);
        p.f.observe();
        assert!(!p.liquidate(), "{bucket}");
    }
    // The clock did run all the time: only the samples in between stopped it.
    assert_eq!(p.f.since(), Some(STEP));
}

#[test]
fn a_value_written_down_stops_loans_at_once_and_liquidates_after_the_wait() {
    let p = Pool::new();
    assert!(p.borrow(70));
    // The thin market has not moved.
    p.f.market(STEP, [VALUE; 2]);
    p.f.publish(TRUE);
    assert!(p.f.guard().lastprice(&p.f.asset()).is_some());
    assert!(!p.borrow(1));
    for elapsed in (STEP..STEP + WAIT).step_by(STEP as usize) {
        p.f.at(elapsed, VALUE);
        assert!(!p.borrow(1));
        assert!(!p.liquidate());
    }
    p.f.at(STEP + WAIT, VALUE);
    assert_eq!(p.f.price(), Some(TRUE));
    assert!(p.liquidate());
}

#[test]
fn one_publisher_of_two_can_neither_liquidate_nor_block() {
    let p = Pool::with(|c| c.nav.as_mut().unwrap().nav_quorum = 2);
    assert!(p.borrow(70));
    for elapsed in (STEP..=STEP + 2 * WAIT).step_by(STEP as usize) {
        p.f.market(elapsed, [VALUE; 2]);
        p.f.publish(TRUE);
        p.f.observe();
        assert_eq!(p.f.price(), Some(VALUE));
        assert!(!p.liquidate());
    }
    assert!(p.borrow(1));
}

#[test]
fn a_price_that_nobody_refreshed_is_not_lent_against() {
    let p = Pool::new();
    p.f.market(1, [TRUE; 2]);
    assert!(p.f.guard().lastprice(&p.f.asset()).is_some());
    assert!(!p.borrow(1));
    // Neither is one whose feeds have stopped too.
    p.f.env.ledger().set_timestamp(START + 20 * HOUR);
    assert_eq!(p.f.price(), None);
}

/// The market when the liquidation of a loan of 70 can first start.
fn steady_fall(per_hour: i128) -> i128 {
    let p = Pool::new();
    assert!(p.borrow(70));
    for step in 1..=250 {
        let price = (VALUE - per_hour / 12 * step).max(TRUE);
        p.f.at(step as u64 * STEP, price);
        if p.liquidate() {
            return price;
        }
    }
    panic!("never");
}

#[test]
fn a_steady_fall_up_to_five_percent_per_hour_is_liquidated_without_a_loss() {
    // 100 tokens cover a debt of 70 down to 0.70.
    for (per_hour, covered) in [(2, true), (5, true), (12, false)] {
        let price = steady_fall(per_hour * CENT);
        assert_eq!(price > 71 * CENT, covered, "{per_hour}: {price}");
    }
}

#[test]
fn lifting_the_market_now_and_then_only_delays_a_liquidation() {
    // One round every two hours. One every 50 minutes still prevents it.
    for (every, prevented) in [(24, false), (10, true)] {
        let p = Pool::new();
        assert!(p.borrow(70));
        let done = (1..=96).any(|step| {
            let lifted = step % every == 0;
            p.f.at(step * STEP, if lifted { 98 * CENT } else { TRUE });
            p.liquidate()
        });
        assert_eq!(!done, prevented);
    }
}

#[test]
fn one_false_feed_beside_an_honest_one_stops_the_pool() {
    let p = Pool::new();
    p.f.market(STEP, [VALUE, 10 * SCALE]);
    p.f.observe();
    assert!(!p.borrow(1));
    // It is gone with the false sample.
    p.f.at(2 * STEP, VALUE);
    assert!(p.borrow(1));
}

#[test]
fn feeds_a_little_apart_for_too_long_start_the_wait_again() {
    let p = Pool::new();
    assert!(p.borrow(70));
    p.f.hold(STEP, WAIT - 3 * STEP, TRUE);
    for bucket in 0..3 {
        p.f.market(
            WAIT + bucket * STEP - 2 * STEP,
            [TRUE, TRUE + TRUE * 11 / 1_000],
        );
        p.f.observe();
    }
    p.f.at(WAIT + STEP, TRUE);
    assert_eq!(p.f.since(), Some(WAIT + STEP));
    assert!(!p.liquidate());
}
