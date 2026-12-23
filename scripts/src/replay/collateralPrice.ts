// contracts/collateral_price for a listed token, written from its lib.rs and low.rs: the price that a pool
// reads. After a fall it answers only while every price seen in a window agrees.
import { bucket, type Guard, reason, resolution, type Point, type Report } from "./guard.js";

const { SOURCES_LOW, NO_SOURCES, DISPERSION, NAV_DEVIATION, NAV_JUMP } = reason;

export type PriceSettings = { wait: number; window: number; maxGap: number; maxDropBps: bigint };
// since is 0 while the wait does not run. clear is the last low reading without a doubt, or the first of any
// kind. back and seen are the first and last reading of a recovery, back is 0 if there is none. floor is the
// lowest price of the fall.
export type Low = {
  since: number; clear: number; back: number; seen: number; floor?: bigint; usable: bigint;
  samples: Map<number, { low: bigint; high: bigint }>;
};
type Reading = {
  lower?: bigint; served?: bigint; low: boolean; writtenDown: boolean; sure: boolean; clear: boolean; value: bigint; usable: bigint;
};

const min = (a: bigint, b: bigint) => a < b ? a : b;
const max = (a: bigint, b: bigint) => a > b ? a : b;

function read(guard: Guard, r: Report): Reading {
  const waiting = r.reasons & NAV_JUMP ? guard.pendingNav?.price : undefined;
  const { value, median: market } = r;
  const differ = r.state === "Halt" && (r.reasons & NAV_DEVIATION) !== 0 && value !== undefined && market !== undefined;
  const served = r.state !== "Halt" ? r.price
    : differ && market >= value && !(r.reasons & ~NAV_DEVIATION) ? value : undefined;
  const sure = !(r.reasons & (NO_SOURCES | SOURCES_LOW | DISPERSION));
  const reference = served ?? value;
  const writtenDown = waiting !== undefined && reference !== undefined && waiting < reference;
  const seen = [market, waiting].filter(p => p !== undefined);
  return {
    lower: seen.length ? [...seen, ...(value === undefined ? [] : [value])].reduce(min) : undefined,
    served: writtenDown ? undefined : served,
    low: writtenDown || (differ && market < value),
    writtenDown,
    sure,
    clear: sure && !(r.reasons & ~(NAV_DEVIATION | NAV_JUMP)),
    value: value ?? 0n,
    usable: r.price,
  };
}

function sample(low: Low, timestamp: number, price: bigint) {
  low.floor = low.floor === undefined ? price : min(low.floor, price);
  const seen = low.samples.get(bucket(timestamp)) ?? { low: price, high: price };
  low.samples.set(bucket(timestamp), { low: min(seen.low, price), high: max(seen.high, price) });
}

export class CollateralPrice {
  low?: Low;
  constructor(private readonly guard: Guard, private readonly settings: PriceSettings) {}

  // The memory after this reading. rounds are the guard's prices from before it. Only a whole window of
  // readings without a gap ends it, with enough fresh feeds that agree and nothing low.
  private next(rounds: Point[], r: Reading, now: number): Low | undefined {
    const { window, maxGap } = this.settings;
    if (!this.low && !r.low) return;
    const low: Low = this.low ? { ...this.low, samples: new Map(this.low.samples) }
      : { since: 0, clear: now, back: 0, seen: 0, floor: undefined, usable: r.usable, samples: new Map() };
    if (!r.writtenDown) {
      const missed = rounds.filter(p => bucket(p.timestamp) >= bucket(low.clear));
      for (const p of missed) sample(low, p.timestamp, p.price);
      // Two buckets back in the band end the wait, but not the memory.
      if (missed.length > 1) low.since = 0;
      if (r.usable !== low.usable) sample(low, now, r.usable);
    }
    low.usable = r.usable;
    if (r.lower !== undefined) sample(low, now, r.lower);
    if (r.sure && !r.low && r.served !== undefined) {
      if (!low.back || now - low.seen > maxGap) low.back = now;
      low.seen = now;
      if (bucket(now) > bucket(low.back)) low.since = 0;
      if (now - low.back >= window) return;
    } else low.back = 0;
    if (r.low && r.clear) {
      if (!low.since || now - low.clear > maxGap) low.since = now;
      low.clear = now;
    }
    for (const key of low.samples.keys()) if (key < bucket(now - window)) low.samples.delete(key);
    if (r.low && r.clear && this.waited(low, now)) low.floor = [...low.samples.values()].map(s => s.low).reduce(min);
    return low;
  }

  private waited(low: Low, now: number) {
    return low.since > 0 && now - low.since >= this.settings.wait;
  }

  private rounds() {
    return this.low ? this.guard.prices(this.settings.window / resolution + 2) : [];
  }

  private answer(low: Low, r: Reading, now: number) {
    const samples = [...low.samples.values()];
    if (!samples.length) return;
    const highest = samples.map(s => s.high).reduce(max);
    const high = max(highest, r.served ?? 0n);
    const floor = high - high / 10_000n * this.settings.maxDropBps;
    if (low.floor === undefined || low.floor < floor) return;
    if (!r.low) return r.served;
    if (r.clear && this.waited(low, now)) return min(highest, r.value);
  }

  observe(now: number) {
    const rounds = this.rounds();
    this.low = this.next(rounds, read(this.guard, this.guard.refresh(now)), now);
    return this.low;
  }

  // Always the guard's view of this moment, never its stored round.
  lastprice(now: number): bigint | undefined {
    const reading = read(this.guard, this.guard.evaluate(now));
    const low = this.next(this.rounds(), reading, now);
    return low ? this.answer(low, reading, now) : reading.served;
  }
}
