import { rpc } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deployment } from "../src/data/deployment";
import { loadLive, readChallenges } from "../src/data/live";
import fixture from "./fixtures/testnet.json";

// Raw RPC answers captured from testnet on 2026-12-22.
const entries: Record<string, object> = fixture.entries;
const events: Record<string, object[]> = fixture.events;
type Request = { id: number; method: string; params: { keys: string[]; filters: { topics: string[][] }[] } };

let requests: Request[];
let fail: (request: Request) => boolean;
const server = () => new rpc.Server(deployment.rpcUrl);

beforeEach(() => {
  requests = [];
  fail = () => false;
  vi.stubGlobal("fetch", async (url: string | URL | Request, init: RequestInit) => {
    expect(String(url)).toBe(deployment.rpcUrl + "/");
    const request: Request = JSON.parse(String(init.body));
    requests.push(request);
    const { id, method, params } = request;
    const answer = fail(request) ? { error: { code: -32600, message: "node is down" } }
      : { result: method === "getEvents"
        ? { events: events[params.filters[0].topics[0][1]], latestLedger: 1, cursor: "" }
        : { entries: params.keys.flatMap(key => entries[key] ?? []), latestLedger: 1 } };
    return Response.json({ jsonrpc: "2.0", id, ...answer });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function board(now = fixture.capturedAt) {
  const { board } = await loadLive(server(), now);
  if (!board.ok) throw new Error(board.reason);
  return board.value.assets;
}

it("reads the whole page in four requests", async () => {
  const live = await loadLive(server(), fixture.capturedAt);
  expect(live).toMatchObject({ board: { ok: true }, challenges: { ok: true }, consumers: { ok: true } });
  expect(requests.map(r => r.method)).toEqual(Array(4).fill("getLedgerEntries"));
});

it("reads price, NAV, deviation limits and the attested snapshot", async () => {
  const [tUSTRY, CETES] = await board();
  expect(tUSTRY).toMatchObject({
    code: "tUSTRY", state: "Normal", reasons: [], price: "1.00025", nav: "1.00", median: "1.00025",
    fresh: 2, total: 2, roundTs: 1797732000, bandBps: { caution: 50, halt: 300 },
    snapshot: { volume24hUsd: "2.12", trades24h: 3, uniqueTraders24h: 2, depthUsd: "18.00", ts: 1797732191 },
  });
  expect(CETES).toMatchObject({ price: "0.059529", nav: "0.05952899999999", snapshot: null });
});

it("keeps a gap between rounds as a gap", async () => {
  const [{ rounds }] = await board();
  expect(rounds).toHaveLength(18);
  expect(rounds.slice(-2).map(r => r.ts)).toEqual([1797726600, 1797732000]);
});

it("gives a halted round no price", async () => {
  const [{ rounds }] = await board();
  expect(rounds.find(r => r.ts === 1797721200)).toEqual({
    ts: 1797721200, price: null, state: "Halt",
    reasons: ["DISPERSION", "NAV_DEVIATION", "CHALLENGED", "FALLBACK_PRICE"],
  });
});

it("reports a last round as old only after 600 s", async () => {
  const [stale] = await board();
  expect(stale.lastRound).toEqual({
    ageSecs: fixture.capturedAt - 1797732000, old: true, text: expect.stringMatching(/^last round 1 day \d+ hours ago$/),
  });
  expect((await board(1797732600))[0].lastRound).toMatchObject({ old: false, text: "last round 10 minutes ago" });
  expect((await board(1797732601))[0].lastRound.old).toBe(true);
});

it("reads an asset without a NAV", async () => {
  const [, , XLM] = await board();
  expect(XLM).toMatchObject({ code: "XLM", nav: null, bandBps: null, snapshot: null, median: "0.11934055521989" });
});

it("lists an asset without a stored round and keeps the others", async () => {
  const { board } = await loadLive(server(), fixture.capturedAt);
  const [latest] = requests.find(r => r.params.keys.length === 12)!.params.keys;
  expect(board.ok && board.value.missing).toEqual([]);
  const saved = entries[latest];
  delete entries[latest];
  const second = await loadLive(server(), fixture.capturedAt);
  entries[latest] = saved;
  if (!second.board.ok) throw new Error(second.board.reason);
  expect(second.board.value.assets.map(a => a.code)).toEqual(["CETES", "XLM"]);
  expect(second.board.value.missing).toMatchObject([{ what: "tUSTRY" }]);
});

it("keeps the other sections when one read fails", async () => {
  fail = r => r.params.keys?.length === 12;
  const live = await loadLive(server(), fixture.capturedAt);
  expect(live.board).toEqual({ ok: false, reason: expect.stringContaining("node is down") });
  expect(live.challenges.ok && live.challenges.value.challenges).toHaveLength(2);
  expect(live.consumers.ok && live.consumers.value.consumers).toHaveLength(3);
});

it("reads the pool and every challenge with its run transactions", async () => {
  const result = await readChallenges(server());
  expect(result).toMatchObject({ pool: "40", missing: [], challenges: [
    { id: "1", asset: "tUSTRY", kind: "ThinMarket", status: "Accepted", bond: "10", reward: "5", openedTs: 1797721256, deadlineTs: null },
    { id: "2", kind: "FalseSnapshot", bond: "20", reward: "5" },
  ] });
  expect(result.challenges[0].txs.finalize).toMatch(/^4e25cde5/);
});

it("finds the transactions of a challenge without a run record in the events", async () => {
  const fromRuns = await readChallenges(server());
  expect(await readChallenges(server(), new Map())).toEqual(fromRuns);
  fail = r => r.method === "getEvents";
  const { challenges, missing } = await readChallenges(server(), new Map());
  expect(challenges[0]).toMatchObject({ status: "Accepted", reward: null, txs: {} });
  expect(missing).toHaveLength(2);
});

it("reads the guarded and the naive side of each consumer", async () => {
  const { consumers } = await loadLive(server(), fixture.capturedAt);
  expect(consumers.ok && consumers.value.consumers).toMatchObject([
    { name: "prediction_market", guard: { id: "11", status: { status: "Settled", side: "No", price: "1.00" } }, naive: { id: "12" } },
    { name: "perp_lite", guard: { id: "1", status: null, vault: "200" }, naive: { id: "2", vault: "210" } },
    { name: "option_lite", guard: { id: "11", status: { status: "Deferred" } }, naive: { status: { status: "Settled", price: "1.00" } } },
  ]);
});
