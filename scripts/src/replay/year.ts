import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { CollateralPrice, type PriceSettings } from "./collateralPrice.js";
import { Guard, resolution, type GuardSettings } from "./guard.js";

const seconds = (iso: string) => Date.parse(iso) / 1000;
export const start = seconds("2025-12-01T00:00:00Z"), end = seconds("2026-12-22T21:00:00Z");

export const guardSettings: GuardSettings = {
  feedMaxAge: 1800, fallbackMaxAge: 3600, minSources: 2, dispersionBps: 50n, cautionBps: 50n, haltBps: 300n,
  navMaxAge: 4 * 86_400, dailyAccrualBps: 1n, jumpBps: 20n,
};
export const priceSettings: PriceSettings = { wait: 7200, window: 3000, maxGap: 900, maxDropBps: 1000n };

// written is the close time of the ledger. A price of 0 is a round without USTRY.
export type Update = { written: number; round: number; price: bigint };
export type Year = { market: Update[]; value: Update[] };

export const checksums = {
  market: "50084f1acf1888f334876a98c59e2ad6da36bb5ac77716dcf4c482d02f9512c7",
  value: "3ef3ed630f2fbf72043efc58c547a535b282767c4756e089f073b4203615bdee",
};

function load(name: keyof Year): Update[] {
  const file = readFileSync(new URL(`../../data/ustry/${name}.csv.gz`, import.meta.url));
  if (createHash("sha256").update(file).digest("hex") !== checksums[name]) throw new Error(name + ".csv.gz has another SHA-256");
  return gunzipSync(file).toString().trim().split("\n").map(line => {
    const [written, round, price] = line.split(",");
    return { written: Number(written), round: Number(round), price: BigInt(price) };
  });
}
export const loadYear = (): Year => ({ market: load("market"), value: load("value") });

export type Options = {
  // Seconds from a mainnet update to its copy.
  late?: number;
  // The guard reads Reflector itself: an empty newest round gives no price, and with directMaxAge
  // neither does a round of that age. Otherwise a copy keeps the last price.
  direct?: boolean; directMaxAge?: number;
  // Another age limit for the published value.
  navMaxAge?: number;
  // The real feed in one place, with min_sources 1, and another wait after a fall.
  oneFeed?: boolean; wait?: number;
  // Moments at which a pool reads the price, and a time without any observe.
  reads?: number[]; silence?: [from: number, to: number];
  // Seconds from a five-minute mark to the observe.
  observeDelay?: number;
};
export type Row = {
  // published is the value as its feed gives it, before the guard judges it.
  time: number; observed: boolean; price?: bigint; published: Update; reasons: number; market?: bigint; value?: bigint; valueAge: number; remembers: boolean;
};

export function replay({ market, value }: Year, options: Options = {}): Row[] {
  const { late = 0, direct, directMaxAge = Infinity, reads = [], silence = [0, 0], observeDelay = 30, navMaxAge = guardSettings.navMaxAge, oneFeed, wait = priceSettings.wait } = options;
  const guard = new Guard({ ...guardSettings, navMaxAge, minSources: oneFeed ? 1 : guardSettings.minSources });
  const oracle = new CollateralPrice(guard, { ...priceSettings, wait });
  const times: { time: number; observed: boolean }[] = reads.map(time => ({ time, observed: false }));
  for (let time = start + observeDelay; time < end; time += resolution) {
    if (time < silence[0] || time > silence[1]) times.push({ time, observed: true });
  }
  times.sort((a, b) => a.time - b.time);
  const rows: Row[] = [];
  let nextMarket = 0, nextValue = 0, copy: Update | undefined, published: Update | undefined;
  for (const { time, observed } of times) {
    for (; market[nextMarket]?.written + late <= time; nextMarket++) {
      if (direct || market[nextMarket].price > 0n) copy = market[nextMarket];
    }
    let update: Update | undefined;
    for (; value[nextValue]?.written + late <= time; nextValue++) update = value[nextValue];
    const feed = copy && time - copy.round < directMaxAge ? { price: copy.price, timestamp: copy.round } : undefined;
    // The one real feed fills both places, unless one is asked for.
    guard.feeds = oneFeed ? [feed] : [feed, feed];
    if (update && update.round > (published?.round ?? 0)) {
      guard.publishNav(update.price, update.round, time);
      published = update;
    }
    // The replay starts with the first copy of both.
    if (!copy || !published) continue;
    if (observed) oracle.observe(time);
    const report = guard.evaluate(time);
    rows.push({
      time, observed, published, price: oracle.lastprice(time), reasons: report.reasons, market: report.median, value: report.value,
      valueAge: time - report.valueTime!,
      remembers: oracle.low !== undefined,
    });
  }
  return rows;
}

export type Stop = { time: number; minutes: number; reasons: number };
export function summary(all: Row[]) {
  const rows = all.filter(r => r.observed), stops: Stop[] = [];
  let next = -1, below = { percent: 0, time: 0 }, abovePercent = 0, falls = 0, oldValues = 0, oldestValue = 0;
  const percent = (part: bigint, whole: bigint) => Number(part * 1_000_000n / whole) / 10_000;
  rows.forEach((r, i) => {
    if (r.remembers) falls++;
    if (r.market !== undefined && r.value !== undefined && percent(r.value - r.market, r.value) > below.percent) {
      below = { percent: percent(r.value - r.market, r.value), time: r.time };
    }
    if (r.price !== undefined) {
      if (r.valueAge > 3600) oldValues++;
      oldestValue = Math.max(oldestValue, r.valueAge);
      if (r.value !== undefined) abovePercent = Math.max(abovePercent, percent(r.price - r.value, r.value));
      return;
    }
    if (next !== i) stops.push({ time: r.time - r.time % resolution, minutes: 0, reasons: 0 });
    const stop = stops.at(-1)!;
    stop.minutes += resolution / 60;
    stop.reasons |= r.reasons;
    next = i + 1;
  });
  return {
    observes: rows.length, stops, minutes: stops.reduce((sum, s) => sum + s.minutes, 0),
    longest: Math.max(0, ...stops.map(s => s.minutes)),
    // The market below the value, the served price above it, and the observes in which a fall was remembered.
    // Prices served with a value older than an hour, and the greatest age in seconds.
    below, abovePercent, falls, oldValues, oldestValue,
  };
}
