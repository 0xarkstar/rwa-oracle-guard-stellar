import { expect, it, vi } from "vitest";
import type { Run } from "../src/data/runs";

it("leaves out records it cannot use and names them with the reason", async () => {
  const { runs } = await vi.importActual<typeof import("../src/data/runs")>("../src/data/runs");
  const good = runs.find(r => r.run.scenario === "thin-pump")!.run;
  const broken = (path: string, run: unknown) => ({ path, run: run as Run });
  const bad = [
    broken("runs/empty.json", null),
    broken("runs/unknown.json", { ...good, scenario: "new-attack" }),
    broken("runs/incomplete.json", { ...good, status: "incomplete" }),
    broken("runs/step.json", { ...good, transactions: [{ step: "new step", hash: good.transactions[0].hash }] }),
    broken("runs/untimed.json", { ...good, transactions: [{ step: "setup refresh", hash: "00" }] }),
    broken("runs/guard.json", { ...good, guard: {} }),
    broken("runs/date.json", { ...good, startedAt: "yesterday" }),
  ];
  vi.doMock("../src/data/runs", () => ({ runs: [...bad, ...runs] }));
  const { activity, replays, unusable } = await import("../src/data/replay");
  expect(replays.map(r => r.path).sort()).toEqual(runs.map(r => r.path).sort());
  expect(activity).toHaveLength(runs.reduce((n, { run }) => n + run.watcher.length, 0));
  expect(unusable.map(u => u.path)).toEqual(bad.map(b => b.path));
  expect(unusable.every(u => u.reason)).toBe(true);
  expect(unusable.slice(1, 5).map(u => u.reason)).toEqual([
    "Unknown scenario: new-attack", "The run is incomplete", "Unknown run step: new step",
    "No ledger time for 00. Run npm --prefix web run tx-times",
  ]);
});
