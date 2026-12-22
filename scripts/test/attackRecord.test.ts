import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { guardReport, type GuardReportValue } from "../src/attack/plan.js";
import {
  json, linkRun, recordPath, save, summarizeChallenges, type Run, type WatcherEvent,
} from "../src/attack/record.js";
import fixture from "./fixtures/attack.json" with { type: "json" };

const startedAt = "2026-12-20T00:00:00.000Z";
const hash = (c: string) => c.repeat(64);
const journal = fixture.journal as unknown as WatcherEvent[];

afterEach(() => {
  vi.restoreAllMocks();
});

function sampleRun(status: Run["status"] = "complete"): Run {
  return {
    scenario: "thin-pump", network: "testnet", startedAt, finishedAt: "2026-12-20T00:10:00.000Z",
    asset: "CDPO7ZDNH7U72EMQSIHI3VK2UJB2PID4QIWZ3S7K73UWFX6J2GASTHIO",
    contracts: { guard: "CCIP3FNFUCTC3I4I35UWJT2M5VPAYPU63AMQIKTVLITU2QKYJ4KNDEWO" },
    transactions: [
      { step: "thin-pump", hash: hash("a") },
      { step: "create guard", hash: hash("b") },
      { step: "cleanup refresh", hash: hash("c") },
    ],
    watcher: journal,
    challenges: summarizeChallenges(journal),
    guard: {
      before: guardReport(fixture.guard.normal as unknown as GuardReportValue),
      after: { ...guardReport(fixture.guard.halted as unknown as GuardReportValue), price: 100000000000000n },
      restored: guardReport(fixture.guard.normal as unknown as GuardReportValue),
    },
    reactions: {
      "option.naive.exercise": { status: "Exercised", amount: 10000000n },
      "prediction.guard.settle": { status: "Deferred", reason: "Guard", reasons: ["NAV_DEVIATION"] },
    },
    observations: { summary: "pump and challenge", fee: 5000000n },
    status, step: "done", cleanupErrors: [],
  };
}

it("summarizes the watcher challenge, bond, transactions and reward", () => {
  expect(summarizeChallenges(journal)).toEqual([{
    id: "1", kind: "ThinMarket", bond: "100000000", outcome: "Accepted", reward: "50000000",
    transactions: {
      commit: hash("b"), reveal: hash("c"), finalize: hash("d"), outcome: hash("e"),
    },
  }]);
  expect(summarizeChallenges([])).toEqual([]);
});

it("serializes bigint values and keeps the run record shape", () => {
  const record = sampleRun();
  expect(recordPath(record)).toBe("runs/thin-pump-1797724800000.json");
  const parsed = JSON.parse(json(record));
  expect(parsed).toMatchObject({
    scenario: "thin-pump", network: "testnet", startedAt, status: "complete",
    asset: record.asset, contracts: record.contracts,
  });
  expect(parsed.transactions).toHaveLength(3);
  expect(parsed.guard.before.state).toBe("Normal");
  expect(parsed.guard.after.state).toBe("Halt");
  expect(parsed.reactions["option.naive.exercise"].amount).toBe("10000000");
  expect(parsed.observations.fee).toBe("5000000");
  expect(parsed.challenges[0].reward).toBe("50000000");
  expect(parsed.cleanupErrors).toEqual([]);
});

it("links the latest run and every recorded transaction at the evidence marker", () => {
  const transactions = [
    { step: "thin-pump", hash: hash("a") },
    { step: "agent commit", hash: hash("f") },
  ];
  const updated = linkRun(fixture.evidence, "thin-pump", "runs/thin-pump-1.json", transactions);
  expect(updated).toContain("- **thin-pump**: <!-- thin-pump --> [record](../runs/thin-pump-1.json)");
  expect(updated).toContain(`[thin-pump aaaaaaaa](https://stellar.expert/explorer/testnet/tx/${hash("a")})`);
  expect(updated).toContain(`[agent commit ffffffff](https://stellar.expert/explorer/testnet/tx/${hash("f")})`);
  expect(updated).toContain("- **stale-nav**: <!-- stale-nav --> No testnet run recorded yet.");
  expect(() => linkRun(fixture.evidence, "thin-pump", "runs/x.json", [{ step: "bad", hash: "1234" }]))
    .toThrow("Invalid transaction hash");
  expect(() => linkRun("# missing", "thin-pump", "runs/x.json", transactions)).toThrow("Missing docs/evidence.md marker");
});

it("writes the run JSON and updates docs/evidence.md only for complete runs", () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const dir = mkdtempSync(join(tmpdir(), "attack-record-"));
  try {
    const root = pathToFileURL(dir + "/");
    const evidence = new URL("docs/evidence.md", root);
    mkdirSync(new URL("docs/", root));
    writeFileSync(evidence, fixture.evidence);
    const complete = sampleRun("complete");
    const path = save(complete, root);
    expect(path).toBe("runs/thin-pump-1797724800000.json");
    expect(JSON.parse(readFileSync(new URL(path, root), "utf8")).status).toBe("complete");
    const text = readFileSync(evidence, "utf8");
    expect(text).toContain("[record](../runs/thin-pump-1797724800000.json)");
    for (const { step, hash } of complete.transactions) expect(text).toContain(`[${step} ${hash.slice(0, 8)}]`);
    expect(existsSync(new URL("README.md", root))).toBe(false);

    writeFileSync(evidence, fixture.evidence);
    const incomplete = sampleRun("incomplete");
    save({ ...incomplete, startedAt: "2026-12-20T00:20:00.000Z" }, root);
    expect(readFileSync(evidence, "utf8")).toBe(fixture.evidence);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
