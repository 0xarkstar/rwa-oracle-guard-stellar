import { Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { expect, it, vi } from "vitest";
import type { Run } from "../src/attack/record.js";
import {
  finalizeWatcherChallenges, issuerFreezePhase, restoreTustry, type Ctx, type RestoreState,
} from "../src/attack/replay.js";
import { assetScVal } from "../src/deploy/guardConfig.js";

const SAC = "CDPO7ZDNH7U72EMQSIHI3VK2UJB2PID4QIWZ3S7K73UWFX6J2GASTHIO";
const pub = {
  marketMaker: Keypair.random().publicKey(), navPublisher: Keypair.random().publicKey(),
  navPublisher2: Keypair.random().publicKey(), issuer: Keypair.random().publicKey(),
  agent: Keypair.random().publicKey(),
};

function runRecord(): Run {
  return {
    scenario: "issuer-freeze", network: "testnet", startedAt: "2026-12-20T00:00:00.000Z",
    asset: SAC, contracts: {}, transactions: [], watcher: [], guard: {}, reactions: {},
    observations: {}, status: "incomplete", step: "start", cleanupErrors: [],
  };
}

const windows = {
  reveal_min_ledgers: 0, reveal_max_secs: 0n, dispute_window_secs: 0n,
  max_caution_secs: 0n, resolve_timeout_secs: 0n,
};

it("keeps the freeze cleanup obligation when the freeze tx fails after landing", async () => {
  let authorized = true;
  const calls: string[] = [];
  const c = {
    ids: { guard: "Cguard", challenge: "Cchallenge" },
    asset: assetScVal({ tag: "Stellar", values: [SAC] }),
    pub,
    lastNavTs: new Map(),
    async call(label: string, _role: string, _id: string, method: string) {
      calls.push(`${label}:${method}`);
      if (label === "issuer-freeze set_authorized false") {
        authorized = false;
        throw new Error("RPC confirmation NOT_FOUND");
      }
      if (label === "cleanup unfreeze") {
        authorized = true;
        return true;
      }
      throw new Error(`unexpected call ${label}`);
    },
    async query(_id: string, method: string) {
      if (method === "authorized") return authorized;
      throw new Error(`unexpected query ${method}`);
    },
    async challenges() { return { windows, last: 0n }; },
    async now() { throw new Error("unexpected now"); },
  } as unknown as Ctx["c"];
  const d = { assets: { tUSTRY: { sacId: SAC } } } as unknown as Ctx["d"];
  const ctx: Ctx = { c, record: runRecord(), watch: { start: 0 }, d };
  const state: RestoreState = { freeze: false };

  await expect(issuerFreezePhase(ctx, state)).rejects.toThrow("NOT_FOUND");
  expect(state.freeze).toBe(true);
  expect(authorized).toBe(false);

  await restoreTustry(ctx, state);
  expect(authorized).toBe(true);
  expect(state.freeze).toBe(false);
  expect(calls).toContain("cleanup unfreeze:set_authorized");
  expect(ctx.record.cleanupErrors.filter(error => error.startsWith("unfreeze:"))).toEqual([]);
});

it("skips the unfreeze transaction when the market maker is already authorized", async () => {
  let authorized = true;
  const calls: string[] = [];
  const c = {
    ids: { guard: "Cguard", challenge: "Cchallenge" },
    asset: assetScVal({ tag: "Stellar", values: [SAC] }),
    pub,
    lastNavTs: new Map(),
    async call(label: string, _role: string, _id: string, method: string) {
      calls.push(`${label}:${method}`);
      throw new Error(`unexpected call ${label}`);
    },
    async query(_id: string, method: string) {
      if (method === "authorized") return authorized;
      throw new Error(`unexpected query ${method}`);
    },
    async challenges() { return { windows, last: 0n }; },
    async now() { throw new Error("unexpected now"); },
  } as unknown as Ctx["c"];
  const d = { assets: { tUSTRY: { sacId: SAC } } } as unknown as Ctx["d"];
  const ctx: Ctx = { c, record: runRecord(), watch: { start: 0 }, d };
  const state: RestoreState = { freeze: true };

  await restoreTustry(ctx, state);
  expect(authorized).toBe(true);
  expect(state.freeze).toBe(false);
  expect(calls.some(call => call.startsWith("cleanup unfreeze"))).toBe(false);
});

function challengeChain(phases: Record<string, [string]>) {
  const asset = assetScVal({ tag: "Stellar", values: [SAC] });
  const records = new Map<string, { phase: [string]; revealed_at: bigint; asset: unknown }>();
  for (const [id, phase] of Object.entries(phases)) {
    records.set(id, { phase, revealed_at: phase[0] === "Committed" ? 0n : 100n, asset: ["Stellar", SAC] });
  }
  const c = {
    ids: { guard: "Cguard", challenge: "Cchallenge" },
    asset,
    pub,
    lastNavTs: new Map(),
    async call(label: string) { throw new Error(`unexpected call ${label}`); },
    async query(id: string, method: string, arg?: xdr.ScVal) {
      if (id === "Cchallenge" && method === "get") {
        const record = records.get(String(scValToNative(arg!)));
        if (!record) throw new Error("UnknownId");
        return record;
      }
      if (id === "Cchallenge" && method === "open_count") {
        return [...records.values()].filter(r => ["Open", "Disputed"].includes(r.phase[0])).length;
      }
      throw new Error(`unexpected query ${method}`);
    },
    async challenges() { return { windows, last: BigInt(records.size) }; },
    async now() { return 1000; },
  } as unknown as Ctx["c"];
  const d = { assets: { tUSTRY: { sacId: SAC } } } as unknown as Ctx["d"];
  return { c, d, records };
}

it("settles on-chain open challenges even without a watcher commit event", async () => {
  const { c, d, records } = challengeChain({ "1": ["Open"] });
  const ctx: Ctx = { c, record: runRecord(), watch: { start: 0 }, d };
  const labels: string[] = [];
  const agentPass = (_ctx: Ctx, label: string) => {
    labels.push(label);
    if (label === "cleanup finalize pass") {
      records.get("1")!.phase = ["Accepted"];
      ctx.record.watcher.push({
        ts: "2026-12-20T00:05:00.000Z", role: "watcher", action: "outcome", result: "Accepted",
        kind: "FalseSnapshot", id: "1", reward: "50000000",
      });
    }
    return { events: [], exit: 0 };
  };

  await finalizeWatcherChallenges(ctx, "cleanup", agentPass);
  expect(labels).toEqual(["cleanup finalize pass"]);
  expect(records.get("1")!.phase).toEqual(["Accepted"]);
  expect(ctx.record.cleanupErrors).toEqual([]);
});

it("records a watcher challenge that is still open after cleanup", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const { c, d } = challengeChain({ "1": ["Open"] });
    const ctx: Ctx = { c, record: runRecord(), watch: { start: 0 }, d };
    const agentPass = (_ctx: Ctx, _label: string) => ({ events: [], exit: 0 });

    await restoreTustry(ctx, { freeze: false }, agentPass);
    expect(ctx.record.cleanupErrors.some(error =>
      error === "challenge finalize: Watcher challenge 1 did not settle (Open)")).toBe(true);
  } finally {
    vi.restoreAllMocks();
  }
});
