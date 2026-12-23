import { rpc } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deployment } from "../src/data/deployment";
import { loadLive, readChallenges, recordedChallenges } from "../src/data/live";
import { runs } from "../src/data/runs";
import { answer, states } from "./fixtures/states.mjs";
import fixture from "./fixtures/testnet.json";

// Raw RPC answers captured from testnet on 2026-12-22.
const entries: Record<string, unknown> = states.now.entries;
const events: Record<string, object[]> = fixture.events;
type Request = {
  id: number; method: string;
  params: { keys: string[]; startLedger?: number; pagination?: { cursor?: string }; filters: { topics: string[][] }[] };
};

let requests: Request[];
let fail: (request: Request) => boolean;
let state: typeof states.now;
let reply: (request: Request) => object;
const server = () => new rpc.Server(deployment.rpcUrl);

beforeEach(() => {
  requests = [];
  fail = () => false;
  state = states.now;
  reply = r => answer(state, r.method, r.params);
  vi.stubGlobal("fetch", async (url: string | URL | Request, init: RequestInit) => {
    expect(String(url)).toBe(deployment.rpcUrl + "/");
    const request: Request = JSON.parse(String(init.body));
    requests.push(request);
    const result = fail(request) ? { error: { code: -32600, message: "node is down" } } : { result: reply(request) };
    return Response.json({ jsonrpc: "2.0", id: request.id, ...result });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function board(now = fixture.capturedAt) {
  const { board } = await loadLive(server(), now);
  if (!board.ok) throw new Error(board.reason);
  return board.value.assets;
}

it("reads the whole page in seven requests", async () => {
  const live = await loadLive(server(), fixture.capturedAt);
  expect(live).toMatchObject({ board: { ok: true }, challenges: { ok: true }, consumers: { ok: true } });
  expect(requests.map(r => r.method)).toEqual(
    expect.arrayContaining([...Array(4).fill("getLedgerEntries"), ...Array(3).fill("simulateTransaction")]));
  expect(requests).toHaveLength(7);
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

it("reads the NAV time and limits, the home market and a live check with its own price", async () => {
  const [tUSTRY, CETES, XLM] = await board();
  expect(tUSTRY).toMatchObject({
    navTs: 1797726646, navMaxAgeSecs: 345_600, dispersionBps: 50,
    schedule: { always_open: false, weekday_mask: 31, open_minute: 810, close_minute: 1200 },
    check: { state: "Halt", reasons: ["NO_SOURCES", "SNAPSHOT_STALE", "FALLBACK_PRICE"], median: null },
  });
  // The stored round was normal while the live check is not, each with its own median.
  expect(CETES).toMatchObject({
    state: "Normal", median: "0.059529", check: { state: "Caution", reasons: ["NAV_DEVIATION"], median: "0.060031", nav: "0.05956238869956" },
  });
  expect(XLM).toMatchObject({ navTs: null, navMaxAgeSecs: null, schedule: { always_open: true }, check: { state: "Normal", nav: null } });
});

it("keeps the stored rounds when the live check fails", async () => {
  fail = r => r.method === "simulateTransaction";
  const { board } = await loadLive(server(), fixture.capturedAt);
  expect(board.ok && board.value.assets.map(a => [a.code, a.check])).toEqual([["tUSTRY", null], ["CETES", null], ["XLM", null]]);
  expect(board.ok && board.value.missing).toHaveLength(3);
});

it("reads the guard at the moments of the runs", async () => {
  state = states.halt;
  expect((await board(state.now))[0]).toMatchObject({ state: "Halt", median: "1.10025", price: "1.00", roundTs: 1797721200 });
  state = states.caution;
  expect((await board(state.now))[0]).toMatchObject({ state: "Caution", reasons: ["NAV_STALE"] });
});

it("reads an asset without a NAV", async () => {
  const [, , XLM] = await board();
  expect(XLM).toMatchObject({ code: "XLM", nav: null, bandBps: null, snapshot: null, median: "0.11934055521989" });
});

it("lists an asset without a stored round and keeps the others", async () => {
  const { board } = await loadLive(server(), fixture.capturedAt);
  const [latest] = requests.find(r => r.params.keys.length === 15)!.params.keys;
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
  fail = r => r.params.keys?.length === 15;
  const live = await loadLive(server(), fixture.capturedAt);
  expect(live.board).toEqual({ ok: false, reason: expect.stringContaining("node is down") });
  expect(live.challenges.ok && live.challenges.value.challenges).toHaveLength(2);
  expect(live.consumers.ok && live.consumers.value.consumers).toHaveLength(3);
});

it("reads the pool and every challenge with its run transactions", async () => {
  const result = await readChallenges(server());
  expect(result).toMatchObject({ pool: "40", missing: [], challenges: [
    { id: "1", asset: "tUSTRY", kind: "ThinMarket", status: "Accepted", bond: "10", reward: "5",
      openedTs: 1797721256, revealedTs: 1797721266, closedTs: 1797721581, deadlineTs: null },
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

it("follows the events past the 10,000 ledgers of one request", async () => {
  const fromRuns = await readChallenges(server());
  const [, one] = Object.values(events);
  const latest = 6_375_606, at = (ledger: number) => `${BigInt(ledger) << 32n}-4294967295`;
  const starts: number[] = [];
  // Like the RPC: a page ends 10,000 ledgers after its start and carries the place to go on from.
  const paged = (moved: number) => (r: Request) => {
    if (r.method !== "getEvents") return answer(state, r.method, r.params);
    const start = r.params.startLedger ?? Number(BigInt(r.params.pagination!.cursor!.split("-")[0]) >> 32n) + 1;
    starts.push(start);
    const end = Math.min(start + 9_999, latest);
    const found = one.map((e, i) => ({ ...e, ledger: (e as { ledger: number }).ledger + (i === 2 ? moved : 0) }));
    return { events: found.filter(e => e.ledger >= start && e.ledger <= end), latestLedger: latest, oldestLedger: 6_254_647, cursor: at(end) };
  };
  reply = paged(25_000);
  const { challenges } = await readChallenges(server(), new Map());
  expect(starts.slice().sort((a, b) => a - b).slice(0, 4)).toEqual([6339520, 6339862, 6349520, 6349862]);
  expect(challenges[0]).toEqual(fromRuns.challenges[0]);
  // Without a closing event the search ends at the latest ledger instead of going round.
  reply = paged(1_000_000);
  expect((await readChallenges(server(), new Map())).challenges[0]).toMatchObject({ closedTs: null, txs: { reveal: expect.any(String) } });
});

it("keeps each challenge's commit when a later run logged its outcome again", async () => {
  expect((await readChallenges(server())).challenges.map(c => c.txs.commit?.slice(0, 8))).toEqual(["b583be12", "1dc10a5e"]);
  const committed = runs.flatMap(({ run }) => run.challenges ?? []).filter(c => c.transactions.commit).map(c => c.id);
  expect(recordedChallenges().map(c => c.id)).toEqual(committed);
  expect(new Set(committed).size).toBe(committed.length);
});

it("keeps the transactions of challenge 4, which RPC will drop", () => {
  expect(recordedChallenges().find(c => c.id === "4")).toMatchObject({
    kind: "ThinMarket", status: "Accepted", bond: "20", reward: "5", openedTs: 1797901227, revealedTs: 1797901237, closedTs: 1797901552,
    txs: { commit: expect.stringMatching(/^780e135a/), reveal: expect.stringMatching(/^6ad37386/), finalize: expect.stringMatching(/^1eca7182/) },
  });
});

it("backs challenge 3 with its run record, closed inside the reveal", () => {
  const three = recordedChallenges().find(c => c.id === "3")!;
  expect(three).toMatchObject({ kind: "LiveStateMismatch", openedTs: 1797900507, revealedTs: 1797900522, closedTs: 1797900522, reward: "5" });
  expect(three.txs.finalize).toBe(three.txs.reveal);
});

it("reads an open challenge with its deadline and without an ending", async () => {
  state = states.open;
  expect(await readChallenges(server())).toMatchObject({ missing: [], challenges: [
    { id: "1", status: "Open", revealedTs: 1797721266, closedTs: null, deadlineTs: 1797721566, reward: null },
  ] });
});

it("reads the guarded and the naive side of each consumer", async () => {
  const { consumers } = await loadLive(server(), fixture.capturedAt);
  expect(consumers.ok && consumers.value.consumers).toMatchObject([
    { name: "prediction_market", guard: { id: "11", status: { status: "Settled", side: "No", price: "1.00" } }, naive: { id: "12" } },
    { name: "perp_lite", guard: { id: "1", status: null, vault: "200", open: false }, naive: { id: "2", vault: "210" } },
    { name: "option_lite", guard: { id: "11", status: { status: "Deferred" } }, naive: { status: { status: "Settled", price: "1.00" } } },
  ]);
});
