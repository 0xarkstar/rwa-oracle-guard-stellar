import { afterEach, expect, it, vi } from "vitest";
import { chainEvents } from "../src/data/chainEvents";
import type { NavReplay } from "../src/data/navReplay";
import type { Run } from "../src/data/runs";
import { say } from "../src/ui/reasons";
import recorded from "../../runs/blend-nav-1797946403995.json";

type Sample = typeof recorded;
const path = "runs/blend-nav-1797946403995.json";

// The page's modules with the three-pool run changed as told.
async function pageWith(change: (record: Sample) => void = () => {}, more: object = {}) {
  const record = structuredClone(recorded);
  change(record);
  vi.resetModules();
  const { runs } = await vi.importActual<typeof import("../src/data/runs")>("../src/data/runs");
  const { default: times } = await vi.importActual<{ default: object }>("../src/data/tx-times.json");
  vi.doMock("../src/data/runs", () => ({ runs: [...runs.filter(r => r.run.scenario !== "blend-nav"), { path, run: record as unknown as Run }] }));
  vi.doMock("../src/data/tx-times.json", () => ({ default: { ...times, ...more } }));
  const { shownRuns } = await import("../src/ui/runs");
  const { unusable } = await import("../src/data/replay");
  return { shownRuns, unusable, first: shownRuns[0] };
}
afterEach(() => {
  vi.doUnmock("../src/data/runs");
  vi.doUnmock("../src/data/tx-times.json");
});

it("opens the page on three pools that got one request", async () => {
  const { first, unusable, shownRuns } = await pageWith();
  expect(unusable).toEqual([]);
  expect(shownRuns.map(s => s.copy.id).slice(0, 2)).toEqual(["blend-nav", "blend-pool"]);
  const { three, steps } = first.replay as NavReplay;
  expect(three).toMatchObject({
    attackPrice: "10.00", nav: "1.00", requested: "95", collateral: "1", haltPercent: "3", market: { volume: "23.28", trades: 9, leastVolume: "1", leastTrades: 2 }, honest: { amount: "5" },
    sweep: { tUSTRY: "9", tUSDC: "9.14" }, trade: { tUSTRY: "0.1", tUSDC: "1" },
    pools: {
      oneFeed: { price: "10.00", state: null, before: "100", after: "5" },
      severalFeeds: { price: "10.00", state: "Normal", before: "100", after: "5" },
      withNav: { price: null, state: "Halt", before: "100", after: "100" },
    },
  });
  expect(steps).toHaveLength(30);
  expect(steps.map(s => s.ts)).toEqual(steps.map(s => s.ts).toSorted((a, b) => a - b));
});

it("tells the run in eleven steps and follows both feeds to the last one", async () => {
  const { first: { hero, replay } } = await pageWith(), { steps, chart, open, cards } = hero!;
  if (!("loans" in chart)) throw new Error("wrong chart");
  expect(steps.map(s => s.title)).toEqual([
    "Attacker buys all 9 tUSTRY on offer", "1 tUSTRY collateral in each pool", "0.1 tUSTRY changes hands at 10.00", "Both feeds now say 10.00",
    "Guard with issuer's value halts", "Two pools lend 95 CETES each", "Third pool refuses the same loan", "Our market maker offers tUSTRY again",
    "Both feeds are back at 1.00", "The guard is back to normal", "Honest loan of 5 CETES"]);
  expect([open, cards]).toEqual([6, []]);
  expect(steps[6].tx).toBe((replay as NavReplay).three.pools.withNav.tx);
  // The guard's own events say when it halted and when it was normal again. Its stored round of those minutes only kept the end.
  const state = (tx: string) => chainEvents.find(e => e.tx === tx && e.event === "state_changed");
  expect([steps[4], steps[9]].map(s => [s.tx.slice(0, 8), state(s.tx)])).toMatchObject([
    ["791a50eb", { state: "Halt", reasons: ["NAV_DEVIATION", "FALLBACK_PRICE"] }], ["f64c7ce1", { state: "Normal" }]]);
  const { loanPicture } = await import("../src/ui/loanChart");
  const measure = (label: string) => label.length * 7;
  for (let w = 200; w < 900; w += 7) {
    const picture = loanPicture(chart, w, 220, measure);
    const places = steps.map(s => picture.x(s.ts));
    expect(places).toEqual([...new Set(places)].sort((a, b) => a - b));
    for (const { ts } of steps) expect(picture.draw(ts, picture.x(ts))).not.toMatch(/(width|height|r)="-|NaN|Infinity/);
  }
  const { x, draw } = loanPicture(chart, 770, 400, measure), at = (i: number) => draw(steps[i].ts, x(steps[i].ts));
  expect(at(2)).not.toMatch(/Both feeds, 10\.00|Loan requests/);
  const labels = (i: number) => at(i).match(/class="lab"[^>]*>[^<]+/g)!.map(t => t.split(">")[1]);
  for (const i of [6, 7]) expect(labels(i)).toEqual(["5 min", "Loan requests", "Both feeds, 10.00", "Issuer's value, 1.00"]);
  for (const i of [8, 9, 10]) expect(labels(i)).toEqual(["5 min", "Loan requests", "Both feeds, 1.00", "Issuer's value, 1.00"]);
  // Where each feed's line ends, and the dot: high at the loan, back at its start value at the last step.
  const lines = (i: number) => [...at(i).matchAll(/<path d="M40 ([\d.]+)H[\d.]+((?:V[\d.]+H[\d.]+)*)" fill="none"/g)].map(([, start, turns]) => [Number(start), Number(turns.match(/V([\d.]+)H[\d.]+$/)?.[1] ?? start)]);
  expect(lines(0)).toHaveLength(2);
  for (const [start, end] of lines(6)) expect(end).toBeLessThan(start - 200);
  for (const [start, end] of lines(10)) expect(end).toBe(start);
  const dot = (i: number) => at(i).match(/<circle[^>]*cy="([^"]+)"/)![1];
  expect(dot(10)).toBe(dot(0));
  expect(dot(6)).not.toBe(dot(0));
});

it("does without clean-up steps that had nothing to send, and without a hash that reached no ledger", async () => {
  const { first } = await pageWith(r => {
    r.transactions = r.transactions.filter(t => !/^cleanup (maker|NAV)/.test(t.step));
    r.transactions.splice(1, 0, { step: "setup sdexFeed set_sep", hash: "f".repeat(64) });
    Object.assign(r.observations.horizon, { absent: ["setup sdexFeed set_sep"] });
  });
  expect(first.copy.id).toBe("blend-nav");
  expect(first.hero!.steps).toHaveLength(9);
});

// Every step that nav-attack can write: its own, those of navGuard.ts and those of navRestore.ts, which it runs before and after.
const each = (names: string[], label: (name: string) => string) => names.map(label);
const pools = ["oneFeed", "severalFeeds", "withNav"], guards = pools.slice(1);
const writes = [
  ...["setup", "cleanup"].flatMap(stage => each([
    "attacker cancels the offer", "maker posts its asks again", "renew demo trades", "sdexFeed set_sep", "secondaryFeed set_sep",
    "NAV navPublisher", "NAV navPublisher2", ...guards.flatMap(name => ["post_snapshot " + name, "refresh " + name]),
  ], name => `${stage} ${name}`)),
  "guard without NAV publish_nav CETES", ...each(guards, name => "setup refresh CETES " + name), "setup sdexFeed CETES",
  "attacker buys out the asks", ...each(pools, name => "attacker supplies tUSTRY " + name), "attacker offers tUSTRY", "second attacker account buys",
  "reporter sdexFeed", "reporter secondaryFeed", ...each(guards, name => "reporter post_snapshot " + name),
  ...each(pools, name => "attacker requests loan " + name), "honest borrow withNav", ...each(pools, name => "attacker withdraws tUSTRY " + name),
];

it("has words for every step the runner can write", async () => {
  const known = new Set(recorded.transactions.map(t => t.step));
  expect([...known].filter(step => !writes.includes(step))).toEqual([]);
  const { first, unusable } = await pageWith(r => {
    const [start, end] = [r.transactions[0].hash, r.transactions.at(-1)!.hash], missing = writes.filter(step => !known.has(step));
    r.transactions.unshift(...missing.filter(step => !step.startsWith("cleanup ")).map(step => ({ step, hash: start })));
    r.transactions.push(...missing.filter(step => step.startsWith("cleanup ")).map(step => ({ step, hash: end })));
  });
  expect(unusable).toEqual([]);
  const { steps } = first.replay;
  expect(new Set(steps.map(s => s.name))).toEqual(new Set(writes));
  expect(steps.filter(s => s.title === s.name)).toEqual([]);
});

it("shows a step it does not know by its name, unless it came during the attack", async () => {
  const step = { step: "setup <new step>", hash: recorded.transactions[0].hash };
  const { first, unusable } = await pageWith(r => { r.transactions.unshift(step); });
  expect([first.copy.id, unusable, first.replay.steps[0].title]).toEqual(["blend-nav", [], step.step]);
  const during = await pageWith(r => { r.transactions.splice(r.transactions.findIndex(t => t.step === "reporter secondaryFeed"), 0, step); });
  expect(during.first.copy.id).toBe("blend-pool");
  expect(during.unusable[0].reason).toBe("Unknown run step: setup <new step>");
});

it("marks a first try that failed on chain and was sent again", async () => {
  const name = "attacker requests loan severalFeeds", [early, failed, late, dropped] = ["a", "b", "c", "d"].map(c => c.repeat(64));
  const { first } = await pageWith(r => {
    const i = r.transactions.findIndex(t => t.step === name);
    r.transactions.splice(i, 0, { step: name, hash: failed });
    // Done, failed and done again under one name: only the middle one failed.
    r.transactions.splice(-1, 0, ...[early, dropped, late].map(hash => ({ step: "cleanup sdexFeed set_sep", hash })));
  }, {
    [early]: { ledger: 6384649, ts: 1797946903 }, [failed]: { ledger: 6384635, ts: 1797946834, failed: true },
    [dropped]: { ledger: 6384649, ts: 1797946904, failed: true }, [late]: { ledger: 6384649, ts: 1797946905 },
  });
  const mark = ", failed and sent again";
  expect(first.replay.steps.filter(s => s.name === "cleanup sdexFeed set_sep").map(s => s.title.endsWith(mark))).toEqual([false, false, true, false]);
  expect(first.replay.steps.filter(s => s.name === name).map(s => s.title)).toEqual([
    "Attacker requests 95 CETES from the pool with several feeds, failed and sent again", "Attacker requests 95 CETES from the pool with several feeds"]);
  expect(first.hero!.steps[5].tx).toBe((first.replay as NavReplay).three.pools.severalFeeds.tx);
});

it("shows amounts with at most two decimals", async () => {
  const { first, unusable } = await pageWith(r => r.summary.pools.forEach((p, i) => {
    p.CETES = { before: "100.0000013", after: i === 2 ? "100.0000013" : "5.0000013" };
  }));
  expect(unusable).toEqual([]);
  const { pools } = (first.replay as NavReplay).three;
  expect(Object.values(pools).map(p => [p.before, p.after])).toEqual([["100", "5"], ["100", "5"], ["100", "100"]]);
});

const pool = (r: Sample, i: number) => r.summary.pools[i];
it.each<[string, (r: Sample) => void, RegExp]>([
  ["the attack stopped half way", r => { r.status = "incomplete"; delete (r as Partial<Sample>).summary; }, /The run is incomplete/],
  ["no honest loan followed", r => { Object.assign(r.summary, { honestLoan: null }); }, /stops before the end/],
  ["the honest loan has no amount", r => { delete (r.summary.honestLoan as Partial<Sample["summary"]["honestLoan"]>).CETES; }, /no amount/],
  ["the honest loan is zero", r => { r.summary.honestLoan.CETES = "0.0000000"; }, /no amount/],
  ["the cost of the asks is missing", r => { delete (r.result.capital as Partial<Sample["result"]["capital"]>).asks; }, /no amount/],
  ["the pool with several feeds refused", r => { pool(r, 1).loan.status = "Refused"; }, /pool with several feeds answered Refused/],
  ["the pool with one feed is not known", r => { pool(r, 0).loan.status = "Unknown"; }, /pool with one feed answered Unknown/],
  ["the third pool lent", r => { pool(r, 2).loan.status = "Borrowed"; }, /pool with the issuer's value answered Borrowed/],
  ["the third pool lost CETES", r => { pool(r, 2).CETES.after = "5.0000000"; }, /holds another amount/],
  ["a pool read a later price", r => { pool(r, 0).priceServed = "1.00000000000000"; }, /pool with one feed read another price/],
  ["the run lists a deviation", r => { (r.summary.deviations as string[]).push("The pool with one feed refused"); }, /went another way/],
  ["another flag also halted the guard", r => { r.guards.during.withNav.reasonNames.push("CHALLENGED"); }, /not halt on that value alone/],
  ["the market was closed", r => { r.summary.marketHours.open = false; }, /outside the market hours/],
  ["the guards differ in more than the issuer's value", r => { r.observations.guards.differences.tUSTRY.push("thresholds"); }, /differ in more/],
  ["the pools started unequal", r => { r.positions.before.severalFeeds.held.CETES = "900000000"; }, /did not start equal/],
  ["the refusal has another cause", r => { r.reactions["withNav.borrow"].transaction.confirmed = false; }, /no confirmed cause/],
  ["the feeds were set back before the loans", r => {
    const [early, late] = ["reporter post_snapshot severalFeeds", "cleanup sdexFeed set_sep"].map(name => r.transactions.find(t => t.step === name)!);
    [early.hash, late.hash] = [late.hash, early.hash];
  }, /not requested while both feeds carried/],
])("falls back to the two-pool run when %s", async (_, change, reason) => {
  const { first, unusable } = await pageWith(change);
  expect(first.copy.id).toBe("blend-pool");
  expect(unusable).toEqual([{ path, reason: expect.stringMatching(reason) }]);
});

it("says how far the price is from the issuer's value and which limit it passed", () => {
  const at = (median: string, nav: string | null = "1.00") => say(["NAV_DEVIATION"], { median, nav, bandBps: { caution: 50, halt: 300 } })[0];
  expect(at("1.0056")).toBe("The market price is 0.56% above the issuer's NAV. Caution starts at 0.5%.");
  expect(at("0.9")).toBe("The market price is 10.00% below the issuer's NAV. Halt starts at 3%.");
  expect(at("1.004")).toBe("The market price is too far from the issuer's NAV.");
  expect(at("1.0056", null)).toBe("The market price is too far from the issuer's NAV.");
});
