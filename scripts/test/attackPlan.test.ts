import { expect, it } from "vitest";
import { scValToNative as native, xdr } from "@stellar/stellar-sdk";
import {
  failureReaction, guardReport, marketOpen, plan, scenarios, simulateClosedMove, type GuardReportValue,
} from "../src/attack/plan.js";
import fixture from "./fixtures/attack.json" with { type: "json" };
import { shortConfig } from "../src/attack/testnet.js";

it("lists the six replay scenarios and a non-empty plan for each", () => {
  expect(scenarios).toEqual([
    "thin-pump", "stale-nav", "stolen-nav-key", "stolen-attester-key", "issuer-freeze", "weekend-fx",
  ]);
  for (const scenario of scenarios) {
    const steps = plan(scenario);
    expect(steps.length).toBeGreaterThan(3);
    expect(steps.every(step => typeof step === "string" && step.length > 0)).toBe(true);
  }
});

it("plans each attack with its consumers, challenge and restore steps", () => {
  expect(plan("thin-pump").join("\n")).toMatch(/1\.20[\s\S]*ThinMarket[\s\S]*dispute window[\s\S]*Restore/);
  expect(plan("stale-nav").join("\n")).toMatch(/max_age_secs=120[\s\S]*NAV_STALE[\s\S]*original config/);
  expect(plan("stolen-nav-key").join("\n")).toMatch(/\+5%[\s\S]*NAV_DISAGREE[\s\S]*\+5 bp[\s\S]*shift <= 5 bps/);
  expect(plan("stolen-attester-key").join("\n")).toMatch(/fake deep snapshot[\s\S]*min_attesters[\s\S]*FalseSnapshot/);
  expect(plan("issuer-freeze").join("\n")).toMatch(/set_authorized\(marketMaker, false\)[\s\S]*ISSUER_FREEZE[\s\S]*set_authorized\(marketMaker, true\)/);
  expect(plan("weekend-fx").join("\n")).toMatch(/CETES[\s\S]*CLOSED_MARKET_MOVE[\s\S]*simulated[\s\S]*no CETES consumers/);
});

it("converts guard reports to a named state and decoded reasons", () => {
  const normal = guardReport(fixture.guard.normal as unknown as GuardReportValue);
  expect(normal.state).toBe("Normal");
  expect(normal.reasonNames).toEqual([]);
  const halted = guardReport(fixture.guard.halted as unknown as GuardReportValue);
  expect(halted.state).toBe("Halt");
  expect(halted.reasonNames).toEqual(["THIN_MARKET", "CHALLENGED"]);
});

it("keeps a simulated closed-market move separate from live results", () => {
  const scale = 10n ** 14n;
  const navMxn = 20n * scale;
  const fx = 5n * 10n ** 12n;
  const moved = simulateClosedMove(scale, navMxn, fx, 14, 50);
  expect(moved.median).toBe(101n * 10n ** 12n);
  expect(moved.shiftedFx).toBe(505n * 10n ** 10n);
  expect(moved.reasons).toEqual(["CLOSED_MARKET_MOVE"]);
  expect(simulateClosedMove(scale, navMxn, fx, 14, 200).reasons).toEqual([]);
  const down = simulateClosedMove(scale, navMxn, 4n * 10n ** 12n, 14, 50);
  expect(down.median).toBe(79_200_000_000_000n);
  expect(down.reasons).toEqual(["CLOSED_MARKET_MOVE"]);
  expect(() => simulateClosedMove(0n, navMxn, fx, 14, 50)).toThrow();
});

it("matches the guard weekday schedule boundaries", () => {
  const schedule = { always_open: false, weekday_mask: 31, open_minute: 810, close_minute: 1200 };
  const at = (y: number, m: number, d: number, h: number, min: number) =>
    Date.UTC(y, m - 1, d, h, min) / 1000;
  expect(marketOpen(schedule, at(2026, 12, 21, 13, 30))).toBe(true);
  expect(marketOpen(schedule, at(2026, 12, 21, 19, 59))).toBe(true);
  expect(marketOpen(schedule, at(2026, 12, 21, 20, 0))).toBe(false);
  expect(marketOpen(schedule, at(2026, 12, 19, 22, 18))).toBe(false);
  expect(marketOpen({ ...schedule, always_open: true }, at(2026, 12, 19, 22, 18))).toBe(true);
});

it("maps simulation contract errors to consumer reactions", () => {
  expect(failureReaction("perp", new Error("HostError: Error(Contract, #9)"))).toEqual({ status: "Healthy" });
  expect(failureReaction("option", new Error("Error(Contract, #8)"))).toEqual({ status: "NotFinal" });
  expect(failureReaction("prediction", new Error("contract error 6"))).toEqual({ status: "Finalized" });
  const unknown = failureReaction("perp", new Error("network down"));
  expect(unknown.status).toBe("Error");
  expect(unknown).toMatchObject({ error: "network down" });
});

it("shortens only nav.max_age_secs in the stored config XDR", () => {
  const key = (name: string) => xdr.ScVal.scvSymbol(name);
  const nav = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: key("max_age_secs"), val: xdr.ScVal.scvU64(345600n) }),
    new xdr.ScMapEntry({ key: key("nav_quorum"), val: xdr.ScVal.scvU32(2) }),
  ]);
  const config = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: key("nav"), val: nav })]);
  expect(native(shortConfig(config))).toEqual({ nav: { max_age_secs: 120n, nav_quorum: 2 } });
  expect(() => shortConfig(xdr.ScVal.scvMap([]))).toThrow("Missing NAV age");
});
