import { readFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";
import { reasonNames } from "../src/replay/guard.js";
import { atLoans, cases, falseRound, loans, report, sideBySide, usd } from "../src/replay/report.js";
import { checksums, guardSettings, loadYear, priceSettings, replay, summary, type Year } from "../src/replay/year.js";

let year: Year;
beforeAll(() => { year = loadYear(); });
const read = (path: string) => readFileSync(new URL("../../" + path, import.meta.url), "utf8");

// Few of these change the numbers of this year, so each one is pinned here.
it("uses the settings that docs/replay.md states", () => {
  expect(guardSettings).toEqual({
    feedMaxAge: 1800, fallbackMaxAge: 3600, minSources: 2, dispersionBps: 50n, cautionBps: 50n, haltBps: 300n,
    navMaxAge: 345_600, dailyAccrualBps: 1n, jumpBps: 20n,
  });
  expect(priceSettings).toEqual({ wait: 7200, window: 3000, maxGap: 900, maxDropBps: 1000n });
});

it("holds every recorded round, with the SHA-256 that its page states", () => {
  expect([year.market.length, year.value.length]).toEqual([111_276, 111_315]);
  expect(year.market.filter(u => u.price === 0n)).toHaveLength(56);
  for (const hash of Object.values(checksums)) expect(read("scripts/data/ustry/README.md")).toContain(hash);
});

it("stops the borrower twice, for 65 minutes in total", () => {
  const { observes, stops, minutes, longest, below, abovePercent, falls } = summary(replay(year));
  expect(stops.map(s => [new Date(s.time * 1000).toISOString(), s.minutes, reasonNames(s.reasons)])).toEqual([
    ["2026-02-20T20:25:00.000Z", 60, ["NO_SOURCES"]],
    ["2026-05-03T13:00:00.000Z", 5, ["NO_SOURCES"]],
  ]);
  expect([observes, minutes, longest]).toEqual([111_420, 65, 60]);
  expect([below.percent, abovePercent, falls]).toEqual([0.7248, 0.5, 0]);
});

it("is without a price three times and for 66 minutes when it is read every second", () => {
  // Without a halt for another reason, a price is missing only while the newest copy is over 1800 s old.
  const rounds = year.market.filter(u => u.price > 0n);
  const gaps = rounds.slice(1).map((u, i) => [rounds[i].round + 1801, u.written]).filter(([from, to]) => to > from);
  const reads = gaps.flatMap(([from, to]) => Array.from({ length: to - from + 120 }, (_, i) => from - 60 + i));
  const missing = replay(year, { reads }).filter(r => !r.observed && r.price === undefined).map(r => r.time);
  const starts = missing.filter((time, i) => time - 1 !== missing[i - 1]);
  expect(starts.map(from => [new Date(from * 1000).toISOString(), missing.filter(t => t >= from && t < from + 7200).length])).toEqual([
    ["2026-02-20T20:25:01.000Z", 3624], ["2026-03-29T00:00:01.000Z", 21], ["2026-05-03T13:00:01.000Z", 323],
  ]);
  expect(Math.round(missing.length / 60)).toBe(66);
});

it("goes on serving while the published value stands still", () => {
  const [before, after] = year.value.flatMap((u, i, all) => all[i + 1]?.written - u.written > 3600 * 6 ? [u, all[i + 1]] : []);
  expect([before, after].map(u => new Date(u.written * 1000).toISOString())).toEqual(
    ["2026-02-20T19:55:14.000Z", "2026-02-21T02:27:25.000Z"]);
  const { oldValues, oldestValue } = summary(replay(year));
  expect([oldValues, (oldestValue / 3600).toFixed(1)]).toEqual([61, "6.5"]);
});

it("never serves the false price of 22 February", () => {
  const observed = atLoans(year);
  expect(observed.map(r => [usd(r.market), usd(r.price)])).toEqual([["106.73728", "1.05792"], ["106.73728", "1.05792"]]);
  expect(atLoans(year, [falseRound, loans[1]]).map(r => usd(r.price))).toEqual(["1.05792", "1.05792"]);
});

it("compares the pool on both prices with pools on one of them", () => {
  expect(sideBySide(year).map(p => [p.name, p.atLoans.map(usd), p.minutes])).toEqual([
    ["Market price alone", ["106.73728", "106.73728"], 65],
    ["Published value alone", ["1.05792", "1.05792"], 0],
    ["Both, compared", ["1.05792", "1.05792"], 65],
  ]);
});

it("counts more stops for late copies, Reflector read directly and a younger value", () => {
  expect(cases.slice(1).map(([, options]) => {
    const { stops, minutes, longest } = summary(replay(year, options));
    return [stops.length, minutes, longest];
  })).toEqual([...Array(5).fill([3, 80, 65]), [31, 295, 60], [81, 640, 80], [2, 370, 365], [2, 65, 60], [2, 65, 60]]);
}, 60_000);

it("serves the same with one feed as with two copies of it", () => {
  const reads = loans, demo = replay(year, { reads });
  expect(replay(year, { reads, oneFeed: true })).toEqual(demo);
  // No fall in this year, so the longer wait is never used.
  expect(replay(year, { reads, oneFeed: true, wait: 43_200 })).toEqual(demo);
}, 60_000);

// While nobody trades, Reflector repeats its last price with a new time.
it("holds one price for ten hours on 24 January, the longest time in the year", () => {
  const runs: { from: number; to: number }[] = [];
  let last: bigint | undefined;
  for (const { price, round } of year.market) {
    if (price === last) runs.at(-1)!.to = round;
    else runs.push({ from: round, to: round });
    last = price;
  }
  const longest = runs.reduce((a, b) => b.to - b.from > a.to - a.from ? b : a);
  expect([longest.from, longest.to].map(t => new Date(t * 1000).toISOString())).toEqual(
    ["2026-01-24T01:55:00.000Z", "2026-01-24T11:55:00.000Z"]);
  expect([3000, 7200, 43_200].map(secs => runs.filter(r => r.to - r.from >= secs).length)).toEqual([720, 70, 0]);
}, 60_000);

it("prints what docs/replay.md shows", () => {
  expect(read("docs/replay.md")).toContain("```text\n" + report(year) + "\n```");
}, 60_000);
