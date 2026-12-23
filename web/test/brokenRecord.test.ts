import { expect, it, vi } from "vitest";
import type { Run } from "../src/data/runs";

it("leaves out records it cannot use and names them with the reason", async () => {
  const { runs } = await vi.importActual<typeof import("../src/data/runs")>("../src/data/runs");
  const good = runs.find(r => r.run.scenario === "thin-pump")!.run;
  const blend = runs.find(r => r.run.scenario === "blend-pool")!.run;
  const unnamed = ({ guard: { after } }: Run) => ({ ...after, reasonNames: undefined });
  const broken = (path: string, run: unknown) => ({ path, run: run as Run });
  const bad = [
    broken("runs/empty.json", null),
    broken("runs/unknown.json", { ...good, scenario: "new-attack" }),
    broken("runs/incomplete.json", { ...good, status: "incomplete" }),
    broken("runs/step.json", { ...good, transactions: [{ step: "new step", hash: good.transactions[0].hash }] }),
    broken("runs/untimed.json", { ...good, transactions: [{ step: "setup refresh", hash: "00" }] }),
    broken("runs/guard.json", { ...good, guard: {} }),
    broken("runs/date.json", { ...good, startedAt: "yesterday" }),
    broken("runs/reasons.json", { ...good, guard: { ...good.guard, after: unnamed(good) } }),
    broken("runs/blend-reasons.json", { ...blend, guard: { ...blend.guard, before: unnamed(blend) } }),
  ];
  vi.doMock("../src/data/runs", () => ({ runs: [...bad, ...runs] }));
  const { replays, unusable } = await import("../src/data/replay");
  expect(replays.map(r => r.path).sort()).toEqual(runs.filter(r => r.run.scenario !== "desk").map(r => r.path).sort());
  expect(unusable.map(u => u.path)).toEqual(bad.map(b => b.path));
  expect(unusable.every(u => u.reason)).toBe(true);
  expect(unusable.slice(1, 5).map(u => u.reason)).toEqual([
    "Unknown scenario: new-attack", "The run is incomplete", "Unknown run step: new step",
    "No ledger time for 00. Run npm --prefix web run tx-times",
  ]);
  expect(unusable.slice(-2).map(u => u.reason)).toEqual([
    "The guard report after has no reasonNames", "The guard report before has no reasonNames"]);
  // The challenges from the records stand in when testnet is down, so they skip a broken record too.
  const { recordedChallenges } = await import("../src/data/live");
  const recorded = runs.flatMap(({ run }) => run.challenges ?? []).filter(c => c.transactions.commit).map(c => c.id);
  expect([...new Set(recordedChallenges().map(c => c.id))].sort()).toEqual([...new Set(recorded)].sort());
}, 20_000);
