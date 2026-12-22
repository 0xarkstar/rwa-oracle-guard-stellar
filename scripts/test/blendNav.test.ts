import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { guardReport } from "../src/attack/plan.js";
import { recordPath } from "../src/attack/record.js";
import { decodeReasons } from "../src/deploy/guardConfig.js";
import { scale, token } from "../src/deploy/plan.js";
import { borrowable } from "../src/blend/math.js";
import {
  collect, configDifferences, navPools, sessionError, withdrawable, withoutNav, type NavPool,
} from "../src/blend/navPlan.js";
import { deviations, navSummary, type Loan } from "../src/blend/navResult.js";
import { steps } from "../src/blend/plan.js";
import { outcome, type Pool } from "../src/blend/result.js";
import deployment from "../../deployments/testnet.json" with { type: "json" };
import run from "../../runs/blend-pool-1797904887227.json" with { type: "json" };
import live from "../../runs/blend-nav-1797946403995.json" with { type: "json" };
import fixture from "./fixtures/guardConfig.json" with { type: "json" };

function revive<T>(value: unknown): T {
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value) as T;
  if (Array.isArray(value)) return value.map(revive) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revive(v)])) as T;
  }
  return value as T;
}
const config = xdr.ScVal.fromXdr(fixture.config, "base64");
const before = revive<{ naive: Pool; guard: Pool }>(run.positions.before);
const after = revive<{ naive: Pool; guard: Pool }>(run.positions.after);

it("leaves out only the NAV of the deployed guard's settings", () => {
  const changed = withoutNav(config);
  expect(configDifferences(config, changed)).toEqual(["nav"]);
  const { nav, ...rest } = scValToNative(changed);
  const { nav: original, ...same } = scValToNative(config);
  expect(nav).toBeNull();
  expect(original).toMatchObject({ nav_quorum: 2 });
  expect(rest).toEqual(same);
  expect(rest.sources).toHaveLength(2);
  expect(() => withoutNav(changed)).toThrow("no NAV");
});

it("starts only while the session is open for long enough", () => {
  const { schedule } = scValToNative(config);
  const at = (iso: string) => sessionError(schedule, Date.parse(iso) / 1000);
  expect(at("2026-12-22T13:29:59Z")).toContain("is closed");
  expect(at("2026-12-22T13:30:00Z")).toBeUndefined();
  expect(at("2026-12-22T19:29:00Z")).toBeUndefined();
  expect(at("2026-12-22T19:31:00Z")).toContain("closes within 30 minutes");
  expect(at("2026-12-26T15:00:00Z")).toContain("is closed");
});

it("leaves an earlier pool with its loan below the utilisation limit", () => {
  const { reserves: { CETES }, held } = after.guard;
  const claim = 100n * token;
  expect(withdrawable(CETES, claim, held.CETES)).toBe(100n * token);
  // The honest loan of 5 CETES.
  const lent = { ...CETES, data: { ...CETES.data, d_supply: 5n * token } };
  const most = withdrawable(lent, claim, 95n * token);
  expect(most).toBeGreaterThan(93n * token);
  const left = { ...lent, data: { ...lent.data, b_supply: lent.data.b_supply - most } };
  expect(borrowable(left)).toBeGreaterThan(0n);
  expect(borrowable({ ...left, data: { ...left.data, b_supply: left.data.b_supply - 11n * token / 10n } })).toBe(0n);
  // A drained pool gives nothing back.
  expect(withdrawable(after.naive.reserves.CETES, claim, after.naive.held.CETES)).toBe(0n);
});

it("takes CETES from the sources in order and buys only the rest", () => {
  const sources = [{ from: "attacker", available: 190n }, { from: "borrower", available: 10n }, { from: "pool", available: 93n }];
  expect(collect(200n, sources)).toEqual({ parts: [{ from: "attacker", amount: 190n }, { from: "borrower", amount: 10n }], missing: 0n });
  expect(collect(300n, sources).missing).toBe(7n);
  expect(collect(-5n, sources)).toEqual({ parts: [], missing: 0n });
});

const bits = (...names: string[]) => Array.from({ length: 18 }, (_, i) => 1 << i).filter(b => names.includes(decodeReasons(b)[0]))
  .reduce((a, b) => a | b, 0);
const report = (state: string, median: bigint, nav: bigint | null, ...reasons: string[]) => guardReport({
  state: [state], reasons: bits(...reasons), price: state === "Halt" ? scale : median, median, nav_usd: nav,
  sources_fresh: 2, sources_total: 2, timestamp: 1n,
} as unknown as Parameters<typeof guardReport>[0]);
const borrowed: Loan = { status: "Borrowed", transaction: "aa" };
const refused: Loan = { status: "Refused", transaction: "bb", error: "Error(WasmVm, InvalidAction)" };
const expected = {
  oneFeed: { oracle: "C1", price: 10n * scale, loan: borrowed },
  severalFeeds: { oracle: "C2", price: 10n * scale, loan: borrowed, report: report("Normal", 10n * scale, null) },
  withNav: { oracle: "C3", price: null, loan: refused, report: report("Halt", 10n * scale, scale, "NAV_DEVIATION", "FALLBACK_PRICE") },
};

it("names every way in which the guards or pools did something else", () => {
  expect(deviations(expected)).toEqual([]);
  const other = {
    oneFeed: { loan: refused },
    severalFeeds: { loan: refused, report: report("Caution", scale, null, "THIN_MARKET", "FALLBACK_PRICE") },
    withNav: { loan: borrowed, report: report("Halt", scale, scale, "DISPERSION", "NAV_DEVIATION") },
  };
  expect(deviations(other)).toEqual([
    "The pool with one feed refused", "The guard without NAV was Caution (THIN_MARKET,FALLBACK_PRICE)",
    "The pool with several feeds refused", "The guard with NAV was Halt (DISPERSION,NAV_DEVIATION)",
    "The pool of the guard with NAV lent",
  ]);
});

const context = {
  session: { schedule: scValToNative(config).schedule, requestedAt: Date.parse("2026-12-22T13:41:00Z") / 1000, open: true },
  thresholds: scValToNative(config).thresholds,
};

it("adds up two drained pools and one that refused", () => {
  const pick = ({ naive, guard }: typeof after) => ({ oneFeed: naive, severalFeeds: naive, withNav: guard });
  const none = { tUSTRY: 0n, tUSDC: 0n, CETES: 0n };
  const CETES = 5_999_259_117_634n;
  const result = {
    ...outcome<NavPool>({
      prices: { tUSTRY: scale, CETES }, states: pick(after), walletBefore: none,
      // 9 bought, 1 left in each drained pool.
      walletAfter: { tUSTRY: 7n * token, tUSDC: -91_400_000n, CETES: 190n * token },
    }),
    capital: { asks: "9.1400000", ownTrade: "1.0000000", total: "10.1400000" },
  };
  const summary = navSummary({
    seen: expected, before: pick(before), after: pick(after), result, requested: 95n * token,
    attackPrice: 10n * scale, nav: scale, honestLoan: { transaction: "cc", amount: 5n * token }, ...context,
  });
  expect(summary.pools.map(p => [p.key, p.state, p.reasons, p.priceServed, p.loan?.status])).toEqual([
    ["oneFeed", null, [], "10.00000000000000", "Borrowed"],
    ["severalFeeds", "Normal", [], "10.00000000000000", "Borrowed"],
    ["withNav", "Halt", ["NAV_DEVIATION", "FALLBACK_PRICE"], null, "Refused"],
  ]);
  expect(summary.pools.map(p => [p.CETES.before, p.CETES.after, p.lenderLoss?.CETES])).toEqual([
    ["100.0000000", "5.0000000", "78.3314548"], ["100.0000000", "5.0000000", "78.3314548"],
    ["100.0000000", "100.0000000", "0.0000000"],
  ]);
  // 7 - 9.14 + 190 CETES at USD 0.0599925911763400
  expect(summary.attacker).toMatchObject({ capitalTUSDC: "10.1400000", netUsd: "9.25859232350460" });
  expect(summary).toMatchObject({ thinMarketRaised: false, deviations: [], honestLoan: { pool: "withNav", CETES: "5.0000000" } });
  expect(summary.feeds).toContain("mocks");
  expect(summary.accounts).toContain("belongs to this project");
  expect(summary.marketHours).toMatchObject({
    days: ["Mon", "Tue", "Wed", "Thu", "Fri"], opensUtc: "13:30", closesUtc: "20:00", open: true,
    loansRequestedAt: "2026-12-22T13:41:00.000Z", note: expect.stringMatching(/inside the token's market hours.*CLOSED_MARKET_MOVE and serves its last normal price if that is at most an hour old, otherwise no price/),
  });
  expect(summary.thinMarketLimits).toEqual({ volume24hUsd: "1.00000000000000", trades24h: 2 });
});

it("sums up a run that broke off after its first loan", () => {
  const { pools, ...summary } = navSummary({
    seen: { ...expected, severalFeeds: { ...expected.severalFeeds, loan: { status: "Unknown", transaction: "dd" } },
      withNav: { ...expected.withNav, loan: undefined } },
    before: { oneFeed: before.naive, severalFeeds: before.naive, withNav: before.guard },
    requested: 95n * token, attackPrice: 10n * scale, nav: scale, ...context,
  });
  expect(pools.map(p => [p.loan?.status, p.CETES.after, p.lenderLoss])).toEqual(
    [["Borrowed", null, null], ["Unknown", null, null], [undefined, null, null]]);
  expect(summary).toMatchObject({ attacker: null, honestLoan: null, deviations: [
    "The outcome of the loan request to severalFeeds is not known", "No loan was requested from withNav",
  ] });
});

it("has its own record name and prints its plan without the network", () => {
  expect(recordPath({ scenario: "blend-nav", startedAt: "2026-12-22T13:31:00.000Z" })).toBe("runs/blend-nav-1797946260000.json");
  expect(navPools).toHaveLength(3);
  const plan = execFileSync(process.execPath, ["--import", "tsx", "src/blend/main.ts", "nav-attack", "--dry-run"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8",
  });
  expect(plan.trim().split("\n")).toHaveLength(steps["nav-attack"].length);
  expect(plan).toMatch(/both mock feeds/);
}, 30_000);

it("keeps the three pools beside the earlier ones", () => {
  const { blend, blendNav, contracts } = deployment;
  expect(Object.keys(blendNav.pools)).toEqual([...navPools]);
  const all = [blendNav.pools, blend.pools, ...blend.earlierPools].flatMap(p => Object.values(p));
  expect(new Set(all).size).toBe(7);
  expect(blendNav.guardWithoutNav).not.toBe(contracts.guard);
});

it("sums up the live run as its record does", () => {
  const { during } = revive<{ during: Record<"severalFeeds" | "withNav", ReturnType<typeof guardReport>> }>(live.guards);
  const { before, after } = revive<Record<"before" | "after", Record<NavPool, Pool>>>(live.positions);
  const loan = (name: NavPool) => {
    const { requestedCETES: _, ...rest } = live.summary.pools.find(p => p.key === name)!.loan;
    return rest as Loan;
  };
  const seen = (name: NavPool, price: bigint | null) => ({ oracle: live.oracles[name], price, loan: loan(name) });
  const { loansRequestedAt, reporter, attack } = live.observations;
  const summary = navSummary({
    seen: {
      oneFeed: seen("oneFeed", 10n * scale), severalFeeds: { ...seen("severalFeeds", 10n * scale), report: during.severalFeeds },
      withNav: { ...seen("withNav", null), report: during.withNav },
    },
    before, after, result: live.result, requested: BigInt(attack.borrowCETES), attackPrice: BigInt(reporter.price), nav: scale,
    honestLoan: { transaction: live.summary.honestLoan.transaction, amount: 5n * token },
    session: { ...context.session, requestedAt: loansRequestedAt }, thresholds: context.thresholds,
  });
  expect(summary).toEqual(live.summary);
  expect(summary.deviations).toEqual([]);
  expect(live).toMatchObject({ status: "complete", cleanupErrors: [] });
  expect(live.observations.horizon).toEqual({ found: live.transactions.length, failed: ["attacker requests loan withNav"] });
});

it("shows why the live run raised no THIN_MARKET", () => {
  const { min_volume_24h_usd, min_trades_24h } = context.thresholds;
  const { snapshot } = live.observations.reporter;
  // USD 23.28 in nine trades against limits of USD 1 and two trades.
  expect([snapshot.volume_24h_usd, snapshot.trades_24h]).toEqual([String(2328n * scale / 100n), 9]);
  expect(snapshot.trades_24h).toBeGreaterThanOrEqual(min_trades_24h);
  // The attacker's own trades alone are above the volume limit.
  const { asks, ownTrade } = live.result.capital;
  expect(Number(asks) + Number(ownTrade)).toBeGreaterThan(Number(min_volume_24h_usd) / Number(scale));
});
