import { expect, it, vi } from "vitest";
import { chainEvents } from "../src/data/chainEvents";
import { deployment } from "../src/data/deployment";
import { replays, unusable } from "../src/data/replay";
import { laterRuns, runs, withoutScreen, type Run } from "../src/data/runs";
import times from "../src/data/tx-times.json";

const find = (scenario: string) => replays.find(r => r.scenario === scenario)!;

it("turns every committed run record into steps in ledger order", () => {
  expect(unusable).toEqual([]);
  expect(replays.map(r => r.path).sort()).toEqual(runs.map(r => r.path).sort());
  expect(replays.map(r => r.startedAt)).toEqual(replays.map(r => r.startedAt).toSorted((a, b) => a - b));
  // The agent logs a challenge's outcome again in a later run, so records can share a hash.
  const hashes = new Set([
    ...[...runs, ...laterRuns].flatMap(({ run }) => run.transactions), ...deployment.blend.setup, ...deployment.blendNav.setup,
  ].map(t => t.hash));
  expect(Object.keys(times).filter(hash => !hashes.has(hash))).toEqual([]);
  // A setup hash is saved before its transaction is sent, so it may never have reached the network.
  expect([...runs, ...laterRuns].flatMap(({ run }) => run.transactions).filter(t => !(t.hash in times))).toEqual([]);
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
  expect(step("f2ebe4a1")).toMatchObject({ lane: "attacker", facts: { "Naive feed price": "1.00" } });
  // The reporter moves the feed ten seconds later. Its copy after the run carries no such claim.
  expect(step("1c421526")).toMatchObject({ ts: 1797721216, facts: { "Naive feed price": "1.20" } });
  expect(step("1e11eac8")!.facts).toEqual({ Asset: "tUSTRY" });
  // The guard halts inside the depth report, before the watcher commits. The event carries no price.
  expect(step("cd86a4c2")).toMatchObject({ ts: 1797721226, guard: {
    state: "Halt", reasons: ["DISPERSION", "NAV_DEVIATION", "FALLBACK_PRICE"], price: null, median: null,
  } });
  expect(step("d51888da")).toMatchObject({ title: "Guarded market defers", facts: { Reasons: "MissingPrice" } });
  expect(step("166e6010")).toMatchObject({
    lane: "naive", title: "Naive market settles", ts: 1797721271, facts: { Result: "Settled Yes", Price: "1.20" },
  });
  expect(step("05ae51eb")).toMatchObject({ lane: "guard", facts: { Result: "Deferred" } });
  expect(step("b8c801ec")).toMatchObject({ lane: "watcher", facts: { Claim: "ThinMarket" }, guard: { state: "Halt" } });
  // Close time 2026-12-19T23:06:21Z, as in the finalize event captured from RPC.
  expect(step("4e25cde5")).toMatchObject({ ledger: 6339585, ts: 1797721581, facts: { "Reward (tUSDC)": "5" } });
});

it("tells a guarded settlement as deferred only where the record or an event says so", async () => {
  vi.resetModules();
  vi.doMock("../src/data/chainEvents", () => ({ chainEvents: chainEvents.filter(e => e.event !== "deferred") }));
  const { replays } = await import("../src/data/replay");
  vi.doUnmock("../src/data/chainEvents");
  const steps = replays.find(r => r.scenario === "thin-pump")!.steps;
  const own = steps.filter(s => s.name === "agent settle" && s.lane === "guard");
  expect(own.map(s => [s.title, s.facts])).toEqual(Array(2).fill(["Guarded market is asked to settle", {}]));
  expect(steps.find(s => s.name === "predictionMarket.settle guard")!.title).toBe("Guarded market defers");
});

it("gives a halt report without a price none", async () => {
  const { runs } = await vi.importActual<typeof import("../src/data/runs")>("../src/data/runs");
  vi.resetModules();
  vi.doMock("../src/data/runs", () => ({ runs: runs.filter(r => r.run.scenario === "issuer-freeze").map(({ path, run }) =>
    ({ path, run: { ...run, guard: { ...run.guard, after: { ...run.guard.after!, price: "0" } } } })) }));
  const { replays } = await import("../src/data/replay");
  vi.doUnmock("../src/data/runs");
  expect(replays[0].steps.find(s => s.name === "issuer-freeze refresh")!.guard).toMatchObject({ state: "Halt", price: null });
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

it("leaves out a record that has no screen yet without calling it broken", () => {
  expect(withoutScreen({ scenario: "blend-nav" } as Run)).toBe(true);
  expect(runs.some(({ run }) => withoutScreen(run))).toBe(false);
  expect(laterRuns.map(r => [r.path, r.run.status])).toEqual([["runs/blend-nav-1797946403995.json", "complete"]]);
  // A broken file still reaches the list of unusable records.
  expect(withoutScreen(null as unknown as Run)).toBe(false);
});

it("keeps the guard's state changes of the run with three pools", () => {
  const { transactions } = laterRuns[0].run;
  const step = (tx: string) => transactions.find(t => t.hash === tx)?.step;
  const events = chainEvents.filter(e => step(e.tx));
  expect(events.map(e => [step(e.tx), e.event === "state_changed" ? [e.state, ...e.reasons] : e.event])).toEqual([
    ["setup NAV navPublisher", ["Caution", "SNAPSHOT_STALE"]], ["setup post_snapshot withNav", ["Normal"]],
    ["reporter post_snapshot withNav", ["Halt", "NAV_DEVIATION", "FALLBACK_PRICE"]],
    ["cleanup sdexFeed set_sep", "set_sep"], ["cleanup NAV navPublisher", ["Normal"]],
  ]);
  for (const { tx, ledger, ts } of events) expect((times as Record<string, unknown>)[tx]).toEqual({ ledger, ts });
});
