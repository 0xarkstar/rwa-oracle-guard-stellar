// Cases of contracts/guard/src/test.rs and contracts/collateral_price/src/test.rs (and test/attacks.rs),
// with the same inputs and the same answers. Most names are those of the Rust tests.
import { describe, expect, it } from "vitest";
import { CollateralPrice } from "../src/replay/collateralPrice.js";
import { Guard, reason, type GuardSettings } from "../src/replay/guard.js";
import { guardSettings, priceSettings } from "../src/replay/year.js";

const { SOURCES_LOW, NO_SOURCES, DISPERSION, NAV_STALE, NAV_DEVIATION, NAV_JUMP } = reason;
const day = 86_400, scale = 10n ** 14n;

describe("guard", () => {
  const now = 4 * day + 9 * 3600, par = 100n * scale, bp = par / 10_000n;
  const settings: GuardSettings = {
    feedMaxAge: 10 * day, fallbackMaxAge: 3 * day, minSources: 1, dispersionBps: 50n, cautionBps: 100n, haltBps: 500n,
    navMaxAge: 10 * day, dailyAccrualBps: 20n, jumpBps: 10n,
  };
  const feeds = (prices: bigint[], timestamp = now) => prices.map(price => ({ price, timestamp }));
  function ready(change: Partial<GuardSettings> = {}) {
    const guard = new Guard({ ...settings, ...change });
    guard.feeds = feeds([par]);
    guard.publishNav(par, now, now);
    return guard;
  }
  const check = (guard: Guard, time = now) => {
    const { state, reasons } = guard.evaluate(time);
    return [state, reasons];
  };

  it("median of one through four", () => {
    const guard = ready();
    for (const [prices, median] of [
      [[par], par], [[par, par + 40n * bp], par + 20n * bp],
      [[par, par + 40n * bp, par + 10n * bp], par + 10n * bp],
      [[par, par + 40n * bp, par + 10n * bp, par - 3n], par + 5n * bp],
    ] as const) {
      guard.feeds = feeds([...prices]);
      expect(guard.evaluate(now)).toMatchObject({ state: "Normal", reasons: 0, median });
    }
  });

  it("invalid samples, age and quorum", () => {
    const guard = ready({ minSources: 2, feedMaxAge: 60 });
    for (const feed of [{ price: 0n, timestamp: now }, { price: -1n, timestamp: now }, { price: par, timestamp: now + 1 }]) {
      guard.feeds = [feed];
      expect(guard.evaluate(now)).toMatchObject({ state: "Halt", reasons: NO_SOURCES, median: undefined });
    }
    guard.feeds = [...feeds([par]), ...feeds([par], now + 30)];
    expect(check(guard, now + 60)).toEqual(["Normal", 0]);
    expect(check(guard, now + 61)).toEqual(["Caution", SOURCES_LOW]);
    expect(check(guard, now + 91)).toEqual(["Halt", NO_SOURCES]);
  });

  it("dispersion_is_strict", () => {
    const guard = ready();
    guard.feeds = feeds([par, par, par + 50n * bp]);
    expect(check(guard)).toEqual(["Normal", 0]);
    guard.feeds = feeds([par, par, par + 50n * bp + 1n]);
    expect(check(guard)).toEqual(["Caution", DISPERSION]);
  });

  it("missing_and_stale_nav", () => {
    const guard = new Guard({ ...settings, navMaxAge: 60 });
    guard.feeds = feeds([par]);
    expect(guard.evaluate(now)).toMatchObject({ state: "Halt", reasons: NAV_STALE, price: 0n });
    guard.publishNav(par, now, now);
    expect(check(guard, now + 60)).toEqual(["Normal", 0]);
    expect(check(guard, now + 61)).toEqual(["Caution", NAV_STALE]);
    expect(check(guard, now + 3 * day)).toEqual(["Caution", NAV_STALE]);
    expect(guard.evaluate(now + 3 * day + 1)).toMatchObject({ state: "Halt", reasons: NAV_STALE, price: par });
  });

  it("nav_thresholds_clamp_both_sides_then_halt", () => {
    const guard = ready();
    for (const sign of [-1n, 1n]) {
      const bound = par + sign * 100n * bp;
      for (const [price, state, reasons, served] of [
        [bound, "Normal", 0, bound], [bound + sign, "Caution", NAV_DEVIATION, bound],
        [par + sign * 500n * bp, "Caution", NAV_DEVIATION, bound],
        [par + sign * (500n * bp + 1n), "Halt", NAV_DEVIATION, par],
      ] as const) {
        guard.feeds = feeds([price]);
        expect(guard.evaluate(now)).toMatchObject({ state, reasons, price: served });
      }
    }
  });

  it("nav_jump_prorates_partial_days", () => {
    for (const [elapsed, allowance] of [[day / 2, 20n], [2 * day, 50n]] as const) {
      for (const extra of [0n, 1n]) {
        const guard = ready();
        guard.publishNav(par - allowance * bp - extra, now + elapsed, now + elapsed);
        expect(check(guard, now + elapsed)).toEqual(extra ? ["Caution", NAV_JUMP] : ["Normal", 0]);
      }
    }
  });

  it("a jump is also measured against the value of 24 hours ago", () => {
    const guard = ready({ dailyAccrualBps: 0n });
    guard.publishNav(par - 6n * bp, now + 300, now + 300);
    expect(guard.pendingNav).toBeUndefined();
    guard.publishNav(par - 12n * bp, now + 600, now + 600);
    expect(guard.pendingNav?.price).toBe(par - 12n * bp);
    expect(() => guard.publishNav(par, now + 600, now + 900)).toThrow("InvalidData");
  });

  it("sep40_history_skips_halts_and_replaces_same_bucket", () => {
    const guard = ready();
    guard.feeds = feeds([par + 200n * bp]);
    guard.refresh(now + 301);
    guard.refresh(now + 329);
    const first = { price: par, timestamp: now }, second = { price: par + 100n * bp, timestamp: now + 300 };
    expect(guard.prices(2)).toEqual([second, first]);
    guard.feeds = feeds([2n * par]);
    expect(guard.refresh(now + 600).price).toBe(second.price);
    expect(guard.prices(1)).toEqual([]);
    expect(guard.prices(3)).toEqual([second, first]);
    guard.feeds = feeds([par]);
    for (let i = 3; i < 80; i++) guard.refresh(now + i * 300);
    expect(guard.prices(1000)).toHaveLength(64);
  });
});

describe("collateral price", () => {
  const start = 20_800 * day, step = 300, cent = scale / 100n, value = scale;
  const { wait, window, maxGap: gap } = priceSettings;

  class Fixture {
    guard: Guard;
    oracle: CollateralPrice;
    now = start;
    constructor(change: Partial<GuardSettings> = {}, settings = priceSettings) {
      this.guard = new Guard({ ...guardSettings, ...change });
      this.oracle = new CollateralPrice(this.guard, settings);
      this.guard.publishNav(value, start, start);
      this.at(0, value);
      expect(this.price()).toBe(value);
    }
    market(elapsed: number, ...prices: bigint[]) {
      this.now = start + elapsed;
      this.guard.feeds = (prices.length === 1 ? [prices[0], prices[0]] : prices).map(price => ({ price, timestamp: this.now }));
    }
    observe() { return this.oracle.observe(this.now); }
    at(elapsed: number, price: bigint) {
      this.market(elapsed, price);
      this.observe();
    }
    hold(from: number, to: number, price: bigint) {
      for (let elapsed = from; elapsed <= to; elapsed += step) this.at(elapsed, price);
    }
    publish(price: bigint) { this.guard.publishNav(price, this.now, this.now); }
    price() { return this.oracle.lastprice(this.now); }
    since() { return this.oracle.low?.since ? this.oracle.low.since - start : undefined; }
  }

  it("the_guards_price_passes_unchanged", () => {
    const f = new Fixture();
    for (const [market, served] of [
      [value + value / 1_000n, value + value / 1_000n], [102n * cent, value + value / 200n], [98n * cent, value - value / 200n],
    ]) {
      f.at(step, market);
      expect(f.price()).toBe(served);
    }
  });

  it("a_false_high_market_gets_the_value_and_no_more", () => {
    const f = new Fixture();
    for (const market of [104n * cent, 10n * scale, 100_000n * scale]) {
      f.at(step, market);
      expect(f.price()).toBe(value);
    }
  });

  it("a_lasting_low_market_is_served_only_after_the_wait", () => {
    const f = new Fixture();
    f.hold(step, wait, 60n * cent);
    expect([f.price(), f.since()]).toEqual([undefined, step]);
    f.at(step + wait - 1, 60n * cent);
    expect(f.price()).toBeUndefined();
    f.at(step + wait, 60n * cent);
    expect(f.price()).toBe(60n * cent);
    const back = 2 * step + wait;
    f.hold(back, back + window - step, value);
    expect([f.price(), f.since()]).toEqual([undefined, undefined]);
    f.at(back + window, value);
    expect(f.price()).toBe(value);
  });

  it("two_buckets_in_a_row_in_the_band_end_the_wait_and_one_does_not", () => {
    const f = new Fixture();
    f.at(step, 60n * cent);
    f.at(2 * step, 98n * cent);
    f.at(2 * step + 1, 10n * scale);
    f.at(3 * step, 60n * cent);
    expect(f.since()).toBe(step);
    f.at(4 * step, 98n * cent);
    f.at(5 * step, 98n * cent);
    expect(f.since()).toBeUndefined();
    f.at(6 * step, 60n * cent);
    expect(f.since()).toBe(6 * step);
  });

  it("a_recovery_stored_in_the_guard_alone_counts", () => {
    const f = new Fixture();
    f.at(step, 60n * cent);
    for (const n of [2, 3]) {
      f.market(n * step, value);
      f.guard.refresh(f.now);
    }
    f.at(4 * step, 60n * cent);
    expect(f.since()).toBe(4 * step);
    f.hold(5 * step, 5 * step + window, 60n * cent);
    expect([...f.observe()!.samples.values()].every(s => s.high === 60n * cent)).toBe(true);
  });

  it("a_gap_starts_the_clock_again", () => {
    const f = new Fixture();
    f.at(step, 60n * cent);
    f.at(step + gap, 60n * cent);
    expect(f.since()).toBe(step);
    const again = step + 2 * gap + 1;
    f.at(again, 60n * cent);
    expect(f.since()).toBe(again);
    f.hold(again, again + wait, 60n * cent);
    f.market(again + wait + gap, 60n * cent);
    expect(f.price()).toBe(60n * cent);
    f.market(again + wait + gap + 1, 60n * cent);
    expect(f.price()).toBeUndefined();
  });

  it("many_calls_or_calls_at_bucket_edges_gain_no_time", () => {
    const f = new Fixture();
    for (const elapsed of [299, 300, 599, 600]) f.at(elapsed, 60n * cent);
    expect([f.price(), f.since()]).toEqual([undefined, 299]);
    for (let i = 1; i <= 120; i++) f.at(600 + i * 5, 60n * cent - BigInt(i));
    expect(f.observe()!.samples.size).toBe(5);
    expect(f.price()).toBeUndefined();
    f.hold(1_500, 1_500 + 2 * window, 60n * cent);
    expect(f.observe()!.samples.size).toBe(11);
  });

  it("a_last_spike_down_does_not_lower_the_answer", () => {
    const f = new Fixture();
    f.hold(step, wait, 60n * cent);
    f.at(step + wait, 55n * cent);
    expect(f.price()).toBe(60n * cent);
    f.at(step + wait + 1, 53n * cent);
    expect(f.price()).toBeUndefined();
  });

  it("an_ongoing_fall_never_serves_a_price_far_above_the_market", () => {
    const f = new Fixture();
    f.hold(step, wait, 95n * cent);
    f.hold(wait + step, wait + window, 50n * cent);
    expect([f.price(), f.since()]).toEqual([undefined, step]);
    f.at(wait + window + step, 50n * cent);
    expect(f.price()).toBe(50n * cent);
  });

  it("the_answer_never_exceeds_a_value_that_came_down", () => {
    const f = new Fixture({ jumpBps: 1_000n });
    f.hold(step, wait, 96n * cent);
    f.at(wait + step, 88n * cent);
    f.publish(92n * cent);
    expect(f.price()).toBe(92n * cent);
  });

  it("feeds_that_differ_give_no_price_and_neither_run_nor_stop_the_clock", () => {
    const f = new Fixture();
    for (const prices of [[10n * scale, value], [cent, value]]) {
      f.market(step, ...prices);
      f.observe();
      expect([f.since(), f.price()]).toEqual([undefined, undefined]);
    }
    f.at(step, 60n * cent);
    f.market(2 * step, 60n * cent, 70n * cent);
    expect(f.observe()!.clear).toBe(start + step);
    f.at(3 * step, 60n * cent);
    expect(f.since()).toBe(step);
  });

  it("every_other_halt_gives_no_price: feeds too old", () => {
    for (const [from, market] of [[step + wait, 10n * scale], [step, 60n * cent]] as const) {
      const f = new Fixture();
      f.hold(from, step + wait, market);
      expect(f.price()).toBe(market < value ? market : value);
      f.now = start + step + wait + 1_801;
      expect(f.price()).toBeUndefined();
      f.observe();
      expect(f.price()).toBeUndefined();
    }
  });

  it("a_stale_or_missing_value_gives_no_price", () => {
    const f = new Fixture();
    for (const [from, market] of [[4 * day + step, 10n * scale], [5 * day, 60n * cent]] as const) {
      f.hold(from, from + wait, market);
      expect(f.price()).toBeUndefined();
    }
  });

  it("a_value_that_jumped_is_not_lent_against_but_does_not_stop_the_clock", () => {
    const f = new Fixture();
    f.at(step, 60n * cent);
    f.publish(60n * cent);
    expect(f.guard.pendingNav).toBeDefined();
    f.hold(2 * step, step + wait, 60n * cent);
    expect(f.price()).toBe(60n * cent);
    f.at(2 * step + wait, 10n * scale);
    expect(f.price()).toBe(60n * cent);
  });

  it("a_false_value_is_limited_by_the_market_and_by_the_guards_steps", () => {
    const without = { jumpBps: 1_000_000n };
    let f = new Fixture(without);
    f.at(step, value);
    f.publish(10n * scale);
    expect(f.price()).toBeUndefined();
    f.hold(step, step + wait, value);
    expect(f.price()).toBe(value);
    f = new Fixture(without);
    f.at(step, value);
    f.publish(50n * cent);
    expect(f.price()).toBe(50n * cent);
    f = new Fixture();
    f.at(step, value);
    f.publish(10n * scale);
    expect(f.price()).toBe(value);
  });

  it("false_samples_needed_for_each_wait", () => {
    for (const [secs, needed] of [[3_600, 2], [7_200, 3], [14_400, 6]]) {
      const f = new Fixture({}, { ...priceSettings, wait: secs });
      let samples = 0;
      for (let elapsed = step; elapsed <= step + secs; elapsed += step) {
        f.now = start + elapsed;
        if ((elapsed - step) % 2_700 === 0) {
          f.market(elapsed, 60n * cent);
          samples++;
        }
        f.observe();
        expect(f.price() !== undefined).toBe(elapsed === step + secs);
      }
      expect(samples).toBe(needed);
    }
  });

  it("a_value_written_down_stops_loans_at_once_and_liquidates_after_the_wait", () => {
    const f = new Fixture();
    f.market(step, value);
    f.publish(60n * cent);
    expect(f.price()).toBeUndefined();
    for (let elapsed = step; elapsed < step + wait; elapsed += step) {
      f.at(elapsed, value);
      expect(f.price()).toBeUndefined();
    }
    f.at(step + wait, value);
    expect(f.price()).toBe(60n * cent);
  });

  it("a_recovery_that_a_second_refresh_replaced_is_seen", () => {
    const f = new Fixture();
    f.at(step, 60n * cent);
    for (let elapsed = 2 * step; elapsed <= step + 2 * wait; elapsed += step) {
      f.market(elapsed, value - BigInt(elapsed));
      f.guard.refresh(f.now);
      f.market(elapsed + 1, 60n * cent);
      f.guard.refresh(f.now);
      expect(f.price()).toBeUndefined();
      f.observe();
      expect(f.price()).toBeUndefined();
    }
  });

  it("silence_after_a_fall_does_not_make_one_false_high_sample_count", () => {
    const f = new Fixture();
    f.at(step, 60n * cent);
    for (const sample of [96n * cent, value, 10n * scale]) {
      f.market(7 * 3_600, sample);
      expect(f.price()).toBeUndefined();
    }
  });

  it("a_price_that_nobody_refreshed_is_not_lent_against", () => {
    const f = new Fixture();
    f.market(1, 60n * cent);
    expect(f.guard.latest?.state).toBe("Normal");
    expect(f.price()).toBeUndefined();
    f.now = start + 20 * 3_600;
    expect(f.price()).toBeUndefined();
  });

  // Blend lends 60 against 100 tokens from a price of 60 / (100 * 0.9 * 0.9).
  const lends60 = (f: Fixture) => (f.price() ?? 0n) * 81n >= 60n * scale;
  function fallen(): [Fixture, number] {
    const f = new Fixture();
    f.hold(step, step + wait, 60n * cent);
    expect(f.price()).toBe(60n * cent);
    return [f, step + wait];
  }

  it("a_pump_that_reaches_the_feeds_one_after_the_other_gets_no_loan", () => {
    for (const silent of [600, window, 3_300, 3_600]) {
      const [f, t] = fallen();
      f.market(t + silent, 130n * cent, 60n * cent);
      f.observe();
      f.market(t + silent + 5, 130n * cent);
      expect(lends60(f)).toBe(false);
    }
  });

  it("a_shallow_low_sample_does_not_hide_the_fall", () => {
    for (const dry of [window, 4_800, 5_400]) {
      const [f, t] = fallen();
      for (let elapsed = step; elapsed < dry; elapsed += step) {
        f.now = start + t + elapsed;
        f.observe();
      }
      f.at(t + dry, 95n * cent);
      f.market(t + dry + step, value);
      expect(lends60(f)).toBe(false);
    }
  });

  it("two_false_samples_a_window_apart_are_no_recovery", () => {
    for (const observed of [false, true]) {
      const [f, t] = fallen(), first = t + step;
      f.at(first, 10n * scale);
      for (let elapsed = step; elapsed < window; elapsed += step) {
        f.now = start + first + elapsed;
        if (observed) f.observe();
      }
      f.market(first + window, 10n * scale);
      expect(lends60(f)).toBe(false);
    }
  });

  it("one_false_feed_for_a_whole_window_is_no_recovery", () => {
    for (const [lie, lifted] of [[140n * cent, 60n * cent], [150n * cent, 150n * cent]]) {
      const [f, t] = fallen();
      for (let elapsed = step; elapsed <= step + window; elapsed += step) {
        const edge = elapsed === step || elapsed === step + window;
        f.market(t + elapsed, lie, edge ? lifted : 60n * cent);
        f.observe();
        expect(lends60(f)).toBe(false);
      }
    }
  });

  it("a_dead_third_feed_stops_neither_liquidation_nor_recovery", () => {
    const f = new Fixture(), back = 2 * step + wait;
    const hold = (from: number, to: number, price: bigint) => {
      for (let elapsed = from; elapsed <= to; elapsed += step) {
        f.market(elapsed, price);
        f.guard.feeds.push(undefined);
        f.observe();
      }
    };
    hold(step, step + wait, 60n * cent);
    expect(f.price()).toBe(60n * cent);
    hold(back, back + window - step, value);
    expect(f.price()).toBeUndefined();
    hold(back + window, back + window, value);
    expect(f.price()).toBe(value);
  });

  it("one late feed starts the recovery again", () => {
    const [f, t] = fallen(), back = t + step, late = back + window / 2;
    f.hold(back, late - step, value);
    f.market(late, value);
    f.guard.feeds[1] = undefined;
    f.observe();
    f.hold(late + step, late + window, value);
    expect(f.price()).toBeUndefined();
    f.at(late + step + window, value);
    expect(f.price()).toBe(value);
  });

  it("a fall that recovers in part is answered at the lower level it holds for the wait", () => {
    const f = new Fixture();
    f.at(step, 50n * cent);
    f.hold(2 * step, wait, 60n * cent);
    expect(f.price()).toBeUndefined();
    f.at(step + wait, 60n * cent);
    expect(f.price()).toBe(60n * cent);
  });

  it("one_false_feed_beside_a_silent_one_is_no_recovery", () => {
    const [f, t] = fallen(), honest = f.guard.feeds[1];
    for (let elapsed = step; elapsed <= 1_800 + 2 * window; elapsed += step) {
      f.market(t + elapsed, value);
      f.guard.feeds[1] = honest;
      f.observe();
      expect(lends60(f)).toBe(false);
    }
  });
});
