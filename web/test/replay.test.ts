import { expect, it } from "vitest";
import { deployment } from "../src/data/deployment";
import { activity, replays, unusable } from "../src/data/replay";
import { runs } from "../src/data/runs";
import times from "../src/data/tx-times.json";

const find = (scenario: string) => replays.find(r => r.scenario === scenario)!;

it("turns every committed run record into steps in ledger order", () => {
  expect(unusable).toEqual([]);
  expect(replays.map(r => r.scenario)).toEqual(
    ["thin-pump", "stolen-nav-key", "stolen-attester-key", "issuer-freeze", "stale-nav", "weekend-fx", "live-mismatch", "blend-pool", "blend-pool"]);
  // The agent logs a challenge's outcome again in a later run, so records can share a hash.
  const hashes = new Set([...runs.flatMap(({ run }) => run.transactions), ...deployment.blend.setup].map(t => t.hash));
  expect(Object.keys(times).sort()).toEqual([...hashes].sort());
  for (const { steps } of replays.slice(0, 5)) {
    const ledgers = steps.map(s => s.ledger!);
    expect(ledgers).toEqual([...ledgers].sort((a, b) => a - b));
    expect(new Set(steps.map(s => s.phase))).toEqual(new Set(["setup", "run", "cleanup"]));
    expect(steps.find(s => s.phase === "run")!.lane).toBe("attacker");
  }
});

it("tells the thin-pump story with ledger times", () => {
  const { path, steps, outcome } = find("thin-pump");
  expect(path).toBe("runs/thin-pump-1797720492787.json");
  expect(steps).toHaveLength(52);
  expect(outcome).toMatchObject({
    guard: { before: { state: "Normal" }, during: { state: "Halt", median: "1.10025" }, restored: { state: "Normal" } },
    naive: {
      prediction: { status: "Settled", side: "Yes", price: "1.20" }, perp: { status: "Liquidated" },
      option: { status: "Settled", price: "1.20" }, exercise: { status: "Exercised", amount: "1" },
    },
    guarded: { prediction: { status: "Deferred" }, perp: { status: "OraclePaused" }, option: { status: "Deferred" } },
    claim: { side: "Yes", amount: "6" },
    challenges: [{ id: "1", kind: "ThinMarket", status: "Accepted", bond: "10", reward: "5" }],
  });
  const step = (hash: string) => steps.find(s => s.tx!.startsWith(hash));
  expect(step("f2ebe4a1")).toMatchObject({ lane: "attacker", facts: { "Naive feed price": "1.20" } });
  expect(step("166e6010")).toMatchObject({
    lane: "naive", title: "Naive market settles", ts: 1797721271, facts: { Result: "Settled Yes", Price: "1.20" },
  });
  expect(step("05ae51eb")).toMatchObject({ lane: "guard", facts: { Result: "Deferred" } });
  expect(step("b8c801ec")).toMatchObject({ lane: "watcher", facts: { Claim: "ThinMarket" }, guard: { state: "Halt" } });
  // Close time 2026-12-19T23:06:21Z, as in the finalize event captured from RPC.
  expect(step("4e25cde5")).toMatchObject({ ledger: 6339585, ts: 1797721581, facts: { "Reward (tUSDC)": "5" } });
});

it("shows the guard's report where the run recorded it", () => {
  const states = (scenario: string) => find(scenario).steps.flatMap(s => s.guard ? s.guard.state : []);
  expect(states("stolen-attester-key")).toEqual(["Normal", "Normal", "Caution", "Caution", "Normal"]);
  expect(states("stolen-nav-key")).toEqual(["Normal", "Caution", "Caution", "Normal", "Normal"]);
  expect(states("issuer-freeze")).toEqual(["Normal", "Halt", "Halt", "Normal"]);
});

it("replays weekend-fx, which has no consumers and no transactions", () => {
  const { asset, steps, outcome } = find("weekend-fx");
  expect(asset).toBe("CETES");
  expect(steps.map(s => [s.tx, s.ledger, s.ts])).toEqual(Array(2).fill([null, null, 1797726691]));
  expect(outcome).toMatchObject({ naive: null, guarded: null, claim: null, challenges: [], guard: { during: { state: "Normal" } } });
});

it("replays the live mismatch that the contract accepted in the reveal", () => {
  const { asset, steps, outcome } = find("live-mismatch");
  expect(asset).toBe("tUSTRY");
  expect(steps).toMatchObject([
    { title: "Watcher commits a bonded challenge", phase: "run", lane: "watcher", ts: 1797900507, guard: null,
      facts: { Challenge: "#3", "Bond (tUSDC)": "10" } },
    { phase: "run", lane: "watcher", ts: 1797900522, ledger: 6375373, guard: { state: "Halt" },
      facts: { Claim: "LiveStateMismatch", Result: "Accepted", "Reward (tUSDC)": "5" } },
  ]);
  const halt = { state: "Halt", reasons: ["NO_SOURCES", "SNAPSHOT_STALE", "FALLBACK_PRICE"] };
  expect(outcome).toMatchObject({
    guard: { before: { state: "Normal" }, live: halt, during: halt, restored: null }, naive: null, guarded: null,
    challenges: [{ id: "3", kind: "LiveStateMismatch", status: "Accepted", bond: "10", reward: "5" }],
  });
  expect(outcome.summary).toContain("accepted the claim in the reveal transaction");
});

it("labels agent activity with its run and time", () => {
  expect(activity).toHaveLength(runs.reduce((n, { run }) => n + run.watcher.length, 0));
  expect(activity.find(a => a.action === "outcome")).toMatchObject({
    run: "thin-pump", runStartedAt: 1797720492, ts: 1797721582, result: "Accepted", asset: "tUSTRY", challenge: "1",
  });
});
