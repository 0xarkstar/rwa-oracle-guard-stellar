import { expect, it, vi } from "vitest";

it("lists a Blend record without its chain events as unusable and opens on another run", async () => {
  const { runs } = await vi.importActual<typeof import("../src/data/runs")>("../src/data/runs");
  const path = "runs/blend-pool-1797904887227.json", mine = new Set(runs.find(r => r.path === path)!.run.transactions.map(t => t.hash));
  const { chainEvents } = await vi.importActual<typeof import("../src/data/chainEvents")>("../src/data/chainEvents");
  vi.doMock("../src/data/chainEvents", () => ({ chainEvents: chainEvents.filter(e => !mine.has(e.tx)) }));
  const { shownRuns } = await import("../src/ui/runs");
  const { unusable } = await import("../src/data/replay");
  expect(shownRuns.filter(s => s.copy.id !== "blend-nav")[0].copy.id).toBe("thin-pump");
  expect(shownRuns.map(s => s.copy.id)).not.toContain("blend-pool");
  expect(unusable).toEqual([{ path, reason: "No event says that the guard changed to Halt" }]);
}, 20_000);
