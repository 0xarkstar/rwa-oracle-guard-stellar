import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  Account, Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal as sc, scValToNative,
  type Transaction, type xdr,
} from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Challenges, due } from "../src/challenges.js";
import { submit, SubmitError, Client, type Challenge, type Prediction } from "../src/client.js";
import { deployment, settings } from "../src/config.js";
import type { Finding, Price, Snapshot } from "../src/detect.js";
import { canonical, explain } from "../src/evidence.js";
import { pass, refreshDue, settleDue } from "../src/run.js";
import { Journal, summary } from "../src/state.js";
import {
  address, asset as encodeAsset, checkTransfer, commitment, i128, snapshot, symbol, u64, variant,
  type Asset, type Claim,
} from "../src/wire.js";

const asset: Asset = ["Other", "RWA"];
const who = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const finding: Finding = { kind: "ThinMarket", evidence: { amount: 100n, accounts: ["a", "b"] } };
const windows = { reveal_min_ledgers: 2, reveal_max_secs: 30n, dispute_window_secs: 60n,
  resolve_timeout_secs: 180n, max_caution_secs: 45n };

let journal: Journal;
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  journal = new Journal(pathToFileURL(mkdtempSync(tmpdir() + "/watcher-") + "/"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(journal.root, { recursive: true });
});

it("loads both market IDs, feeds and SACs from the committed deployment", () => {
  const file = new URL("testnet.json", journal.root);
  copyFileSync(new URL("../../deployments/testnet.json", import.meta.url), file);
  const { contracts, markets, assets } = JSON.parse(readFileSync(file, "utf8"));
  expect(deployment(file)).toMatchObject({
    ...contracts, assets, markets: [markets.guard, markets.naive],
  });
});

it.each(["contracts.sdexFeed", "markets.naive", "assets.tUSDC.sacId"])(
  "names the missing deployment field %s", path => {
    const file = new URL("testnet.json", journal.root);
    const data = JSON.parse(readFileSync(new URL("../../deployments/testnet.json", import.meta.url), "utf8"));
    const keys = path.split(".");
    const field = keys.pop()!;
    delete keys.reduce((value, key) => value[key], data)[field];
    writeFileSync(file, JSON.stringify(data));
    expect(() => deployment(file)).toThrow(`${path}. Run the testnet contract deployment step`);
  });

// Recorded from ChallengeClient::commitment_of in a temporary copy of
// contracts/challenge/src/test.rs using Fixture::new().asset and .salt,
// Address::from_str(who), [42; 32] and the full evidence:<hex> URI.
it.each([
  ["ThinMarket", "748342f6a7dcb13248a55650f7da68ceea49e35f780c47a35b8fbb0ff5fc553d"],
  ["LiveStateMismatch", "98e7c8efa36d12694ce48da4496f3863a2b3fd3268f901e8244778d49f49b63f"],
] as const)("matches the Rust %s vector", (kind, expected) => {
  const digest = commitment(asset, { kind, hash: "2a".repeat(32) }, Buffer.alloc(32, 7), who);
  expect(digest.toString("hex")).toBe(expected);
});

it("encodes snapshot fields with symbol keys and the contract integer widths", () => {
  const value = { volume_24h_usd: 123n, depth_usd: 4n, trades_24h: 2, unique_traders_24h: 1, ts: 6n };
  const wire = snapshot(value);
  expect(scValToNative(wire)).toEqual(value);
  if (wire.type !== "scvMap") throw new Error("Expected map");
  expect(wire.value?.map(e => [e.key.type, e.val.type])).toEqual(
    ["scvI128", "scvU32", "scvU64", "scvU32", "scvI128"].map(t => ["scvSymbol", t]));
});

it("rejects a bond that escalates during simulation", () => {
  const auth = [{ rootInvocation: { subInvocations: [{ function: {
    type: "sorobanAuthorizedFunctionTypeContractFn",
    contractFn: { functionName: "transfer", args: [null, null, i128(101n)] },
  } }] } }] as unknown as xdr.SorobanAuthorizationEntry[];
  expect(() => checkTransfer(auth, 100n)).toThrow();
  expect(() => checkTransfer(auth, 101n)).not.toThrow();
  expect(() => checkTransfer([], 101n)).toThrow();
});

it("retries the same envelope on TRY_AGAIN_LATER, then polls to confirmation", async () => {
  const tx = new TransactionBuilder(new Account(who, "1"), {
    fee: "200000", networkPassphrase: Networks.TESTNET,
  }).setTimeout(60).build();
  const sendTransaction = vi.fn().mockResolvedValueOnce({ status: "TRY_AGAIN_LATER" })
    .mockResolvedValueOnce({ status: "PENDING" });
  const getTransaction = vi.fn().mockResolvedValueOnce({ status: "NOT_FOUND" })
    .mockResolvedValueOnce({ status: "SUCCESS" });
  await expect(submit({ sendTransaction, getTransaction }, tx, async () => {})).resolves.toMatchObject({ status: "SUCCESS" });
  expect(sendTransaction.mock.calls).toEqual([[tx], [tx]]);
  expect(getTransaction).toHaveBeenCalledTimes(2);
});

function prediction(a: Asset, expiry: bigint, status: Prediction["status"]): Prediction {
  return {
    spec: {
      oracle: "guard", oracle_kind: ["Guard"], asset: a, condition: ["PriceAbove", 100n],
      collateral: "token", close_ts: 200n, expiry_ts: expiry, settle_window_secs: 600n,
      max_defer_secs: 1200n, question: "Above 100?",
    },
    resolution: 300n, pools: { yes: 12n, no: 4n }, status,
  };
}

it("reads a Soroban market and optional historical guard round through simulation", async () => {
  const guard = StrKey.encodeContract(Buffer.alloc(32));
  const ids = { guard, predictionMarket: StrKey.encodeContract(Buffer.alloc(32, 1)) };
  const key = Keypair.fromPublicKey(who);
  const map = (fields: Record<string, xdr.ScVal>) =>
    sc(new Map(Object.entries(fields).map(([name, value]) => [symbol(name), value])));
  const market = map({
    spec: map({
      oracle: address(guard), oracle_kind: variant("Guard"), asset: encodeAsset(asset),
      condition: variant("PriceAbove", i128(100n)), collateral: address(guard), question: sc("Above 100?"),
      close_ts: u64(200n), expiry_ts: u64(650n), settle_window_secs: u64(600n), max_defer_secs: u64(1200n),
    }),
    resolution: u64(300n), pools: map({ yes: i128(12n), no: i128(4n) }),
    status: variant("Deferred", variant("Guard", sc(8, { type: "u32" }))),
  });
  const round = map({ state: variant("Halt"), reasons: sc(8, { type: "u32" }), price: i128(0n), timestamp: u64(600n) });
  const replies = [market, round, sc(null)];
  const calls: unknown[] = [];
  const server = {
    getAccount: async () => new Account(who, "0"),
    simulateTransaction: async (tx: Transaction) => {
      const op = tx.operations[0];
      if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw Error();
      const { functionName, args } = op.func.invokeContract;
      calls.push([functionName.toString(), ...args]);
      return { transactionData: {}, result: { retval: replies.shift() } };
    },
  };
  const client = new Client(server as unknown as Client["server"], ids as Client["ids"],
    { agent: key, attester: key, marketMaker: key });
  const expected = prediction(asset, 650n, ["Deferred", ["Guard", 8]]);
  expected.spec.oracle = expected.spec.collateral = guard;
  expect(await client.market(1n)).toEqual(expected);
  expect(await client.round_at(asset, 650n)).toEqual({ state: ["Halt"], reasons: 8, price: 0n, timestamp: 600n });
  expect(await client.round_at(asset, 350n)).toBeNull();
  expect(calls).toEqual([["market", u64(1n)], ["round_at", encodeAsset(asset), u64(650n)],
    ["round_at", encodeAsset(asset), u64(350n)]]);
});

it("selects one routine refresh per asset per bucket", () => {
  expect(refreshDue(journal, asset, 300)).toBe(true);
  journal.log({ role: "keeper", action: "refresh", asset, bucket: 1 });
  expect(refreshDue(new Journal(journal.root), asset, 599)).toBe(false);
  expect(refreshDue(journal, ["Other", "B"], 599)).toBe(true);
  expect(refreshDue(journal, asset, 600)).toBe(true);
});

it("settles from expiry through deferrals until the contract settles or voids", () => {
  const market = prediction(asset, 600n, ["Open"]);
  expect(settleDue(market, 599n)).toBe(false);
  expect(settleDue(market, 600n)).toBe(true);
  expect(settleDue(prediction(asset, 600n, ["Deferred", ["Guard", 8]]), 601n)).toBe(true);
  expect(settleDue(prediction(asset, 600n, ["Deferred", ["MissingPrice"]]), 1800n)).toBe(true);
  expect(settleDue(prediction(asset, 600n, ["Settled", ["Yes"], 101n]), 601n)).toBe(false);
  expect(settleDue(prediction(asset, 600n, ["Void"]), 1801n)).toBe(false);
});

it("matches inclusive reveal and exclusive dispute deadlines", () => {
  const record = { phase: ["Committed"], committed_at: 0n, revealed_at: 10n, caution: true } as Challenge;
  expect(due(record, windows, 30n)).toBeUndefined();
  expect(due(record, windows, 31n)).toBe("expire");
  record.phase = ["Open"];
  expect(due(record, windows, 54n)).toBeUndefined();
  expect(due(record, windows, 55n)).toBe("expire_caution");
  expect(due(record, windows, 70n)).toBe("finalize");
  record.phase = ["Disputed"];
  expect(due(record, windows, 249n)).toBe("expire_caution");
  expect(due(record, windows, 250n)).toBe("resolve_timeout");
});

it("uses a template offline and canonicalizes keys recursively", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await explain(finding)).toContain("low trading volume");
  expect(fetch).not.toHaveBeenCalled();
  expect(canonical({ z: { y: 3n, x: 2 }, a: 0 })).toBe('{"a":0,"z":{"x":2,"y":"3"}}');
});

it("limits the model's output and falls back on failure", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ content: [{ text: "word ".repeat(100) }] }))
    .mockRejectedValueOnce(new Error("unavailable"));
  vi.stubGlobal("fetch", fetch);
  const env = { ANTHROPIC_API_KEY: "fixture", AGENT_LLM_MODEL: "model" };
  expect((await explain(finding, env)).split(" ")).toHaveLength(80);
  expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe("model");
  expect(await explain(finding, env)).toBe(await explain(finding, {}));
});

function fixture(assetUnderTest = asset) {
  const record: Challenge = {
    asset: assetUnderTest, challenger: who, commitment: Buffer.alloc(32), ledger: 10, committed_at: 10n,
    revealed_at: 0n, bond: 100n, disputer: null, caution: false, phase: ["Committed"], claim: ["Hidden"],
  };
  const server = { getLatestLedger: vi.fn().mockResolvedValue({ sequence: 12, closeTime: "20" }) };
  const client = {
    who, server, challenges: async () => ({ windows, last: 1n }), get: async () => record,
    open_count: vi.fn().mockResolvedValue(0), required_bond: vi.fn().mockResolvedValue(100n),
    commitment_of: vi.fn(async (a: Asset, c: Claim, s: Uint8Array) => commitment(a, c, s, who)),
    commit: vi.fn(async (_: Asset, digest: Uint8Array, _bond: bigint, save: (tx: string) => void) => {
      save("tx1");
      record.commitment = digest;
      return { hash: "tx1", value: 1n, ts: 10 };
    }),
    reveal: vi.fn(async (_: bigint, c: Claim, s: Uint8Array) => {
      expect(s).toHaveLength(32);
      expect(commitment(assetUnderTest, c, s, who)).toEqual(record.commitment);
      record.phase = ["Open"];
      record.revealed_at = record.committed_at + 10n;
      return { hash: "tx2", ts: 20 };
    }),
  };
  const watcher = (max = 100n) => new Challenges(client as unknown as Client, new Journal(journal.root), max);
  return { client, record, watcher };
}

it("skips expensive, covered and unverifiable claims before commit", async () => {
  const { client, record, watcher } = fixture();
  await watcher(99n).file(asset, finding);
  client.open_count.mockResolvedValue(1);
  record.phase = ["Disputed"];
  record.claim = ["Revealed", ["Evidence", { kind: finding.kind, evidence_hash: Buffer.alloc(32) }]];
  await watcher().file(asset, finding);
  record.claim = ["Revealed", ["Evidence", { kind: "WashTrading", evidence_hash: Buffer.alloc(32) }]];
  client.commitment_of.mockResolvedValue(Buffer.alloc(32));
  await expect(watcher().file(asset, finding)).rejects.toThrow("Invalid commitment");
  expect(client.commit).not.toHaveBeenCalled();
  expect(new Journal(journal.root).events.map(e => e.result)).toEqual(["over_max", "already_open", "commitment_mismatch"]);
});

it("simulates the layout with a throwaway claim and salt before committing", async () => {
  const { client, watcher } = fixture();
  await watcher().file(asset, finding);
  expect(client.commitment_of).toHaveBeenCalledBefore(client.commit);
  const [, probe, salt] = client.commitment_of.mock.calls[0];
  const [, claim, actualSalt] = client.reveal.mock.calls[0];
  expect(probe.kind).toBe(claim.kind);
  expect(probe.hash).toMatch(/^[a-f0-9]{64}$/);
  expect(probe.hash).not.toBe(claim.hash);
  expect(salt).toHaveLength(32);
  expect(salt).not.toEqual(actualSalt);
});

it("waits for reveal, saves hashed evidence and suppresses a second filing after restart", async () => {
  const { client, watcher } = fixture();
  client.server.getLatestLedger.mockResolvedValueOnce({ sequence: 11, closeTime: "15" });
  await watcher().file(asset, finding);
  expect(client.server.getLatestLedger).toHaveBeenCalledTimes(2);
  expect(client.reveal).toHaveBeenCalledOnce();
  await watcher().file(asset, finding);
  expect(client.commit).toHaveBeenCalledOnce();
  const events = new Journal(journal.root).events;
  expect(events.at(-1)?.result).toBe("duplicate");
  const hash = events[0].evidence_hash;
  const file = JSON.parse(readFileSync(new URL(`evidence/${hash}.json`, journal.root), "utf8"));
  expect(createHash("sha256").update(canonical(file.evidence)).digest("hex")).toBe(hash);
  expect(file.explanation).toContain("low trading volume");
  expect(JSON.stringify(events)).not.toContain("salt");
});

it("recovers an interrupted commit via its on-chain digest", async () => {
  const { client, watcher } = fixture();
  client.server.getLatestLedger.mockRejectedValueOnce(new Error("offline"));
  await expect(watcher().file(asset, finding)).rejects.toThrow();
  await watcher().keep();
  expect(client.reveal).toHaveBeenCalledOnce();
  expect(client.commit).toHaveBeenCalledOnce();
});

it("counts terminal results once and uses integer tUSDC accounting", () => {
  for (const [i, result] of ["Accepted", "Expired", "Rejected", "Refunded"].entries()) {
    const ctx = { role: "watcher" as const, id: String(i), bond: 100n, reward: i === 0 ? 35n : 0n };
    journal.log({ ...ctx, action: "commit" });
    journal.log({ ...ctx, action: "outcome" }, result);
    journal.log({ ...ctx, action: "outcome" }, result);
  }
  expect(summary(journal.events)).toEqual({ filed: 4, won: 1, slashed: 2, refunded: 1, net_tUSDC: "-0.0000165" });
});

it.each(["rejected", "failed", "unconfirmed"] as const)("handles %s commit without risking a duplicate", async result => {
  const { client, watcher } = fixture();
  client.commit.mockImplementationOnce(async (_a, _digest, _bond, save) => {
    save("failed_tx");
    throw new SubmitError("failed_tx", result);
  });
  await expect(watcher().file(asset, finding)).rejects.toThrow(result);
  await watcher().file(asset, finding);
  expect(client.commit).toHaveBeenCalledTimes(result === "unconfirmed" ? 1 : 2);
});

it("does not lock a bond when a mismatch has recovered", async () => {
  const { client, watcher } = fixture();
  Object.assign(client, {
    status: async () => ({ state: ["Normal"] }), evaluate: async () => ({ state: ["Normal"] }),
  });
  await watcher().file(asset, { kind: "LiveStateMismatch", evidence: {} });
  expect(client.commit).not.toHaveBeenCalled();
  expect(new Journal(journal.root).events[0].result).toBe("recovered");
});

const usd = 10n ** 14n;
function trade(ts: number, base: string, counter: string, from = "maker", to = "trader") {
  return { id: String(ts), ledger_close_time: new Date(ts * 1000).toISOString(),
    base_account: from, counter_account: to, base_amount: base, counter_amount: counter };
}

function marketFixture() {
  const a: Asset = ["Other", "tUSTRY"];
  const { client, record } = fixture(a);
  const data = {
    rpc: 90_000, horizon: 90_000, trades: [] as ReturnType<typeof trade>[], book: false,
    bid: 99, ask: 101, amount: "5", askAmount: "",
    others: {} as Record<string, Snapshot>, posted: null as Snapshot | null,
    nav: null as Price | null, pending: null as Price | null,
    pendingTime: 89_990n, anchor: undefined as Price | undefined,
    previous: undefined as Price | undefined, latest: undefined as Price | undefined,
  };
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    if (url.pathname === "/") return Response.json({
      history_latest_ledger_closed_at: new Date(data.horizon * 1000).toISOString(),
    });
    if (url.pathname === "/order_book") return Response.json(data.book ? {
      bids: [{ price_r: { n: data.bid, d: 100 }, amount: data.amount }],
      asks: [{ price_r: { n: data.ask, d: 100 }, amount: data.askAmount || data.amount }],
    } : { bids: [], asks: [] });
    if (url.pathname !== "/trades") throw Error("Unexpected request");
    const records = url.searchParams.has("cursor") ? [] : data.trades;
    return Response.json({ _embedded: { records }, _links: { next: { href: "/trades?cursor=next" } } });
  });
  client.server.getLatestLedger.mockImplementation(async () => ({ closeTime: String(data.rpc), sequence: 12 }));
  const receipt = () => ({ hash: "write", ts: data.rpc });
  const local = {
    ...client, ids: { assets: { tUSTRY: { issuer: who }, tUSDC: { issuer: who } },
      markets: [] as string[], horizonUrl: "https://example.invalid", sdexFeed: "sdex", secondaryFeed: "venue" },
    assets: async () => [a], status: async () => ({ state: ["Normal"] }),
    evaluate: async () => ({ state: ["Normal"] }), challenges: async () => ({ last: 0n, windows }),
    inputs: async () => ({
      config: { sources: [], nav: { expected_daily_accrual_bps: 1, jump_tolerance_bps: 20 } },
      nav: data.nav && { ...data.nav, low: data.nav.price - 1n, high: data.nav.price + 1n },
      snapshots: { ...data.others, ...(data.posted && { [who]: data.posted }) },
      pendingBounds: async () => ({
        latest: data.latest!, anchor: data.anchor ?? data.latest!,
        current: { price: data.pending!.price, timestamp: data.pendingTime },
      }),
      pending: data.pending, posted: data.posted, previous: data.previous, latest: data.latest,
    }),
    post_snapshot: vi.fn(async (_: Asset, value: Snapshot) => {
      data.posted = value;
      return receipt();
    }),
    set_sep: vi.fn(receipt), refresh: vi.fn(receipt), claimable: async () => 0n,
  };
  return { data, client: local, run: () => {
    record.committed_at = BigInt(data.rpc);
    return pass(local as unknown as Client, new Journal(journal.root));
  } };
}

it("compares accepted NAVs at ledger times even when the oldest vote came 12 hours earlier", async () => {
  const { data, client, run } = marketFixture();
  const price = usd + usd * 2075n / 1_000_000n; // 20.75 bps fits a day of accrual plus 20 bps.
  data.previous = { price: usd, timestamp: 3600n };
  data.latest = { price, timestamp: 90_000n };
  data.nav = { price, timestamp: 46_800n };
  await run();
  expect(client.commit).not.toHaveBeenCalled();
  expect(new Journal(journal.root).events.find(e => e.nav)?.nav?.timestamp).toBe("46800");
});

it("quotes the second venue from the schedule, not from the accepted NAV", async () => {
  const { data, client, run } = marketFixture();
  data.book = true;
  data.nav = { price: usd * 101n / 100n, timestamp: 89_000n };
  await run();
  expect(client.set_sep).toHaveBeenCalledWith("venue", ["Other", "tUSTRY"],
    { price: usd * 10_005n / 10_000n, timestamp: 90_000n });
});

it("challenges a pending jump while using only accepted NAV for history", async () => {
  const { data, client, run } = marketFixture();
  data.book = true;
  data.nav = { price: usd, timestamp: 89_000n };
  data.latest = { price: usd, timestamp: 89_010n };
  data.pending = { price: 2n * usd, timestamp: 89_900n };
  await run();
  expect(client.set_sep).toHaveBeenCalledWith("venue", ["Other", "tUSTRY"],
    { price: usd * 10_005n / 10_000n, timestamp: 90_000n });
  expect(client.commit).toHaveBeenCalledOnce();
  expect(client.reveal.mock.calls[0][1].kind).toBe("NavMisreport");
  expect(new Journal(journal.root).events.filter(e => e.action === "observe_nav").map(e => e.nav)).toEqual([
    { price: String(usd), timestamp: "89000", low: String(usd - 1n), high: String(usd + 1n) },
  ]);
});

it("detects a pending jump only outside the rolling bound, even with an older vote", async () => {
  const { data, client, run } = marketFixture();
  data.anchor = { price: usd, timestamp: data.pendingTime - 86_400n };
  data.latest = { price: usd + usd / 1_000n, timestamp: 89_980n };
  data.nav = { price: data.latest.price, timestamp: 89_970n };
  data.pending = { price: usd + usd * 22n / 10_000n, timestamp: 89_960n };
  await run();
  expect(client.reveal).toHaveBeenCalledOnce();
  const { kind, hash } = client.reveal.mock.calls[0][1];
  expect(kind).toBe("NavMisreport");
  const file = JSON.parse(readFileSync(new URL(`evidence/${hash}.json`, journal.root), "utf8"));
  expect(file.evidence.evidence).toMatchObject({
    previous: { timestamp: String(data.anchor.timestamp) }, current: { timestamp: String(data.pendingTime) },
  });
});

it("checks the latest checkpoint even in the same ledger when the rolling anchor allows the move", async () => {
  const { data, client, run } = marketFixture();
  data.anchor = { price: usd, timestamp: data.pendingTime - 86_400n };
  data.latest = { price: usd, timestamp: data.pendingTime };
  data.nav = { price: usd, timestamp: 1_000n };
  data.pending = { price: usd + usd * 205n / 100_000n, timestamp: 89_000n };
  await run();
  expect(client.reveal.mock.calls.map(([, c]) => c.kind)).toEqual(["NavMisreport"]);
});

it("allows exact accrual by ledger time despite closely spaced votes", async () => {
  const { data, client, run } = marketFixture();
  data.latest = { price: usd, timestamp: data.pendingTime - 86_400n };
  data.nav = { price: usd, timestamp: data.latest.timestamp };
  data.pending = { price: usd + usd * 21n / 10_000n, timestamp: data.nav.timestamp + 1n };
  await run();
  expect(client.commit).not.toHaveBeenCalled();
});

it("keeps reporting but marks the pass incomplete if the pending ledger is unavailable", async () => {
  const { data, client, run } = marketFixture();
  data.nav = { price: usd, timestamp: 89_000n };
  data.pending = { price: 2n * usd, timestamp: 89_900n };
  const inputs = client.inputs;
  client.inputs = async () => ({
    ...await inputs(), pendingBounds: async () => { throw Error("missing ledger"); },
  });
  await expect(run()).rejects.toThrow("Pass incomplete");
  expect(client.post_snapshot).toHaveBeenCalledOnce();
  expect(client.commit).not.toHaveBeenCalled();
  expect(new Journal(journal.root).events).toContainEqual(expect.objectContaining({
    action: "check_pending_nav", result: "error",
  }));
});

it("refreshes stale deployment feeds before checking live state and bonds the next pump at base", async () => {
  const { data, client, run } = marketFixture();
  data.book = true;
  data.nav = { price: usd, timestamp: 87_900n };
  let refreshed = false;
  client.refresh.mockImplementation(() => {
    refreshed = true;
    return { hash: "refresh", ts: data.rpc };
  });
  const evaluate = vi.fn(async () => ({ state: [refreshed ? "Normal" : "Halt"] }));
  client.evaluate = evaluate;
  client.required_bond.mockImplementation(async () => client.commit.mock.calls.length ? 200_000_000n : 100_000_000n);
  await run();
  expect(client.set_sep).toHaveBeenCalledTimes(2);
  expect(client.post_snapshot).toHaveBeenCalledBefore(client.refresh);
  expect(client.refresh).toHaveBeenCalledBefore(evaluate);
  expect(client.required_bond).not.toHaveBeenCalled();
  expect(client.commit).not.toHaveBeenCalled();

  data.rpc = data.horizon = 90_060;
  data.trades = [trade(90_050, "0.005", "0.50")];
  await run();
  expect(client.refresh).toHaveBeenCalledOnce();
  expect(client.commit).toHaveBeenCalledOnce();
  expect(client.commit.mock.calls[0][2]).toBe(100_000_000n);
  expect(client.reveal.mock.calls[0][1].kind).toBe("ThinMarket");
});

it("challenges a stricter live state that persists after a failed refresh", async () => {
  const { client, run } = marketFixture();
  client.refresh.mockRejectedValueOnce(new Error("refresh failed"));
  client.evaluate = async () => ({ state: ["Halt"] });
  await expect(run()).rejects.toThrow("Pass incomplete");
  expect(client.refresh).toHaveBeenCalledBefore(client.commit);
  expect(client.reveal.mock.calls[0][1].kind).toBe("LiveStateMismatch");
});

it("waits for a new refresh attempt before challenging a mismatch in an already refreshed bucket", async () => {
  const { client, run } = marketFixture();
  await run();
  client.evaluate = async () => ({ state: ["Halt"] });
  await run();
  expect(client.refresh).toHaveBeenCalledOnce();
  expect(client.commit).not.toHaveBeenCalled();
});

it("allows a pump at the default cap after two bond doublings", async () => {
  const { data, client, run } = marketFixture();
  expect(settings().maxBond).toBe(400_000_000n);
  client.required_bond.mockResolvedValue(400_000_000n);
  data.nav = { price: usd, timestamp: 89_000n };
  data.trades = [trade(89_990, "0.005", "0.50")];
  await run();
  expect(client.commit.mock.calls[0][2]).toBe(400_000_000n);
  expect(client.reveal.mock.calls[0][1].kind).toBe("ThinMarket");
});

it("reports a deep book midpoint without filing a quote-only claim", async () => {
  const { data, client, run } = marketFixture();
  Object.assign(data, { book: true, bid: 103, ask: 104, amount: "10000" });
  data.nav = { price: usd, timestamp: 89_000n };
  await run();
  expect(data.posted?.depth_usd).toBe(20_400n * usd);
  expect(client.required_bond).not.toHaveBeenCalled();
});

it("files the two quotes as ThinMarket evidence after reporting and refreshing a thin book", async () => {
  const { data, client, run } = marketFixture();
  Object.assign(data, { book: true, bid: 148, ask: 150, amount: "0.01" });
  data.nav = { price: usd, timestamp: 89_000n };
  data.trades = [trade(80_000, "1", "1.49")];
  await run();
  expect(client.set_sep).toHaveBeenCalledWith("sdex", ["Other", "tUSTRY"],
    { price: 149n * usd / 100n, timestamp: 90_000n });
  expect(client.set_sep).toHaveBeenCalledBefore(client.refresh);
  expect(client.refresh).toHaveBeenCalledBefore(client.commit);
  const { kind, hash } = client.reveal.mock.calls[0][1];
  expect(kind).toBe("ThinMarket");
  const file = JSON.parse(readFileSync(new URL(`evidence/${hash}.json`, journal.root), "utf8"));
  expect(file.evidence.evidence).toMatchObject({
    referenceSource: "nav", reference: String(usd), price: String(149n * usd / 100n),
    book: {
      bid: { price_r: { n: 148, d: 100 }, amount: "0.01" },
      ask: { price_r: { n: 150, d: 100 }, amount: "0.01" },
    },
  });
});

it.each([
  { side: "bid", bid: 93, ask: 101, amount: "5", askAmount: "10000" },
  { side: "ask", bid: 99, ask: 109, amount: "10000", askAmount: "5" },
])("uses $side depth when that quote alone narrows the spread", async ({ side, ...book }) => {
  const { data, client, run } = marketFixture();
  Object.assign(data, { book: true, ...book });
  await run();
  data.rpc = data.horizon = 90_060;
  data.bid = 99;
  data.ask = 101;
  await run();
  expect(client.reveal.mock.calls.map(([, c]) => c.kind)).toEqual(["ThinMarket"]);
  const { hash } = client.reveal.mock.calls[0][1];
  const file = JSON.parse(readFileSync(new URL(`evidence/${hash}.json`, journal.root), "utf8"));
  expect(file.evidence.evidence.side).toBe(side);
});

it.each([
  { side: "bid", bid: 99, ask: 104, amount: "10000", askAmount: "5", move: { bid: 102 } },
  { side: "ask", bid: 96, ask: 101, amount: "5", askAmount: "10000", move: { ask: 98 } },
])("does not challenge a sustained deep $side move in the first quote-only window", async ({ side, move, ...book }) => {
  const { data, client, run } = marketFixture();
  Object.assign(data, { book: true, ...book });
  data.nav = { price: usd, timestamp: 89_000n };
  await run();
  data.rpc = data.horizon = 90_060;
  Object.assign(data, move);
  await run();
  expect(client.commit).not.toHaveBeenCalled();
  data.rpc = data.horizon = 90_120;
  await run();
  expect(client.commit).not.toHaveBeenCalled();
});

it("uses an earlier confirmed mid during the first quote-only window", async () => {
  const { data, client, run } = marketFixture();
  data.book = true;
  await run();
  expect(client.commit).not.toHaveBeenCalled();
  data.rpc = data.horizon = 90_060;
  data.bid = 148;
  data.ask = 150;
  await run();
  expect(client.reveal.mock.calls.map(([, c]) => c.kind)).toEqual(["ThinMarket"]);
});

it("settles Sep40Only before overwriting the last sample from the expiry bucket", async () => {
  const { data, client, run } = marketFixture();
  const market = prediction(["Other", "tUSTRY"], 90_000n, ["Open"]);
  market.spec.oracle_kind = ["Sep40Only"];
  market.spec.oracle = "sdex";
  client.ids.markets = ["2"];
  let latest: bigint | undefined;
  Object.assign(client, {
    market: async () => market,
    set_sep: async (_id: string, _asset: Asset, sample: { timestamp: bigint }) => {
      latest = sample.timestamp;
      return { hash: "feed", ts: data.rpc };
    },
    settle: async () => {
      market.status = latest === 90_060n ? ["Settled", ["No"], usd] : ["Deferred", ["MissingPrice"]];
      return { hash: "settle", ts: data.rpc, value: market.status };
    },
  });
  await run();
  expect(market.status[0]).toBe("Deferred");
  data.book = true;
  data.rpc = data.horizon = 90_060;
  await run();
  expect(market.status[0]).toBe("Deferred");
  // The bucket can change between fetching the market and reading the book.
  data.rpc = data.horizon = 90_299;
  const inputs = client.inputs;
  client.inputs = async () => {
    data.rpc = data.horizon = 90_301;
    return inputs();
  };
  await run();
  expect(market.status[0]).toBe("Settled");
  expect(latest).toBe(90_301n);
});

it("files ThinMarket on a 0.50 tUSDC trade at $100 against NAV with no book", async () => {
  const { data, client, run } = marketFixture();
  data.nav = { price: usd, timestamp: 89_000n };
  data.trades = [trade(89_990, "0.005", "0.50", "a", "b")];
  await run();
  expect(client.set_sep).toHaveBeenCalledWith("sdex", ["Other", "tUSTRY"], { price: 100n * usd, timestamp: 90_000n });
  expect(client.commit).toHaveBeenCalledOnce();
  expect(client.reveal.mock.calls[0][1].kind).toBe("ThinMarket");
});

it("detects a single $1.50 print against the last trade before the window", async () => {
  const { data, client, run } = marketFixture();
  data.trades = [trade(89_990, "1", "1.50", "a", "b"), trade(86_400, "1", "1")];
  await run();
  expect(client.commit).toHaveBeenCalledOnce();
  expect(client.reveal.mock.calls[0][1].kind).toBe("ThinMarket");
});

it("uses the pre-window book mid across restarts when there is no NAV or earlier trade", async () => {
  const { data, client, run } = marketFixture();
  data.book = true;
  await run();
  data.rpc = data.horizon = 90_301;
  data.book = false;
  data.trades = [trade(90_300, "1", "1.50")];
  await run();
  expect(client.commit).toHaveBeenCalledOnce();
});

it("ignores the bootstrap maker/trader round trip at the default thresholds", async () => {
  const { data, client, run } = marketFixture();
  data.nav = { price: usd, timestamp: 89_000n };
  data.book = true;
  data.trades = [trade(89_970, "1", "0.99", "trader", "maker"), trade(89_960, "1", "1.01")];
  await run();
  expect(client.set_sep).toHaveBeenCalledWith("sdex", ["Other", "tUSTRY"], { price: usd, timestamp: 90_000n });
  expect(client.required_bond).not.toHaveBeenCalled();
});

it("does not challenge an honest snapshot when a late trade reaches Horizon", async () => {
  const { data, client, run } = marketFixture();
  data.horizon = 89_995;
  data.trades = [trade(89_980, "1", "1")];
  await run();
  const first = data.posted;
  data.rpc = data.horizon = 90_060;
  data.trades.unshift(trade(90_000, "1", "1"));
  await run();
  expect(client.required_bond).not.toHaveBeenCalled();
  expect(first).toMatchObject({ ts: 89_995n, trades_24h: 1 });
  expect(data.posted?.trades_24h).toBe(2);
});

it("checks each covered attester at its own timestamp and only waits for the reporter's snapshot", async () => {
  const { data, client, run } = marketFixture();
  data.trades = [trade(89_990, "1", "1")];
  const empty = { ts: 89_980n, trades_24h: 0, volume_24h_usd: 0n, depth_usd: usd, unique_traders_24h: 0 };
  data.others = { honest: empty, false: { ...empty, trades_24h: 2 }, future: { ...empty, ts: 90_010n } };
  await run();
  expect(client.post_snapshot).toHaveBeenCalledOnce();
  expect(client.reveal).toHaveBeenCalledOnce();
  const { kind, hash } = client.reveal.mock.calls[0][1];
  expect(kind).toBe("FalseSnapshot");
  const file = JSON.parse(readFileSync(new URL(`evidence/${hash}.json`, journal.root), "utf8"));
  expect(file.evidence.evidence).toMatchObject({ attester: "false", differences: ["trades_24h"] });
});

it("waits for Horizon to cover an existing snapshot before challenging it", async () => {
  const { data, client, run } = marketFixture();
  data.horizon = 89_995;
  data.posted = { ts: 90_000n, trades_24h: 2, volume_24h_usd: 2n * usd, depth_usd: 0n, unique_traders_24h: 2 };
  await run();
  expect(client.required_bond).not.toHaveBeenCalled();
  expect(client.post_snapshot).not.toHaveBeenCalled();
  data.horizon = 90_000;
  await run();
  expect(client.reveal.mock.calls[0][1].kind).toBe("FalseSnapshot");
});

it("runs two passes with mocked Horizon, feeds, settlement, refresh and withdrawal", async () => {
  vi.stubGlobal("fetch", async (url: string) => new URL(url).pathname === "/"
    ? Response.json({ history_latest_ledger_closed_at: new Date(600_000).toISOString() })
    : new URL(url).pathname === "/order_book"
    ? Response.json({ bids: [{ price_r: { n: 99, d: 100 }, amount: "1" }],
        asks: [{ price_r: { n: 101, d: 100 }, amount: "1" }] })
    : Response.json({ _embedded: { records: [] }, _links: {} }));
  const write = () => vi.fn().mockResolvedValue({ hash: "transfer", ts: 600 });
  const a: Asset = ["Other", "tUSTRY"];
  const ids = {
    assets: { tUSTRY: { issuer: who }, tUSDC: { issuer: who } }, markets: [1, { id: "2" }], guard: "guard",
    horizonUrl: "https://example.invalid", sdexFeed: "sdex", secondaryFeed: "venue",
  };
  const price = 10n ** 14n;
  const client = {
    ids, server: { getLatestLedger: async () => ({ sequence: 10, closeTime: "600" }) },
    assets: async () => [a], status: async () => ({ state: ["Normal"] }),
    evaluate: async () => ({ state: ["Normal"] }),
    challenges: async () => ({ last: 0n, windows }),
    inputs: async () => ({
      config: { sources: [{ source: ["Sep40", { contract: "sdex", asset }] }],
        nav: { expected_daily_accrual_bps: 1, jump_tolerance_bps: 20 } },
      nav: { price, low: price, high: price, timestamp: 10n },
    }),
    market: vi.fn().mockResolvedValueOnce(prediction(a, 600n, ["Open"]))
      .mockResolvedValueOnce(prediction(a, 601n, ["Open"]))
      .mockResolvedValueOnce(prediction(a, 600n, ["Settled", ["No"], 90n]))
      .mockResolvedValueOnce(prediction(a, 601n, ["Void"])),
    claimable: vi.fn().mockResolvedValueOnce(100n).mockResolvedValue(0n),
    post_snapshot: write(), set_sep: write(), refresh: write(), settle: write(), withdraw: write(),
  };
  for (let i = 0; i < 2; i++) await pass(client as unknown as Client, journal, {
    spread: -5n, window: 300, move: 100, volume: 1000n, accounts: 2, maxBond: 5n, tolerance: 50,
  });
  expect(client.set_sep).toHaveBeenCalledWith("sdex", asset, { price, timestamp: 600n });
  expect(client.set_sep).toHaveBeenCalledWith("venue", a, { price: price * 9995n / 10000n, timestamp: 600n });
  expect(client.post_snapshot).toHaveBeenCalledTimes(2);
  expect(client.refresh).toHaveBeenCalledOnce();
  expect(client.settle).toHaveBeenCalledExactlyOnceWith(1n);
  expect(client.withdraw).toHaveBeenCalledOnce();
});

it("records the actual pool payout and dispute share only once", async () => {
  const { client, record, watcher } = fixture();
  await watcher().file(asset, finding);
  record.disputer = "disputer";
  record.phase = ["Accepted"];
  const accepted = vi.fn().mockResolvedValue({ reward: 3n, tx: "settlement" });
  Object.assign(client, { accepted });
  await watcher().keep();
  await watcher().keep();
  expect(accepted).toHaveBeenCalledExactlyOnceWith(1n, 10);
  const events = new Journal(journal.root).events;
  expect(events.at(-1)).toMatchObject({ tx: "settlement", reward: "53", result: "Accepted" });
  expect(summary(events)).toMatchObject({ filed: 1, won: 1, net_tUSDC: "0.0000053" });
});

function keeperFixture() {
  const other: Asset = ["Other", "B"];
  const calls: string[] = [];
  const client = {
    ids: {
      assets: { tUSTRY: { issuer: who }, tUSDC: { issuer: who } }, guard: "guard",
      markets: [1, "2", { id: 3 }], horizonUrl: "https://example.invalid",
    },
    server: { getLatestLedger: async () => ({ closeTime: "900" }) },
    assets: async () => [asset, other], challenges: async () => ({ last: 0n, windows }),
    status: async () => ({ state: ["Normal"] }), evaluate: async () => ({ state: ["Normal"] }),
    inputs: async () => ({ config: { sources: [] } }), claimable: async () => 0n,
    market: async (id: bigint) => id === 1n ? prediction(other, 900n, ["Open"]) :
      prediction([...asset], id === 2n ? 650n : 350n, ["Deferred", ["Guard", 8]]),
    refresh: vi.fn(async (a: Asset) => {
      calls.push("refresh " + a[1]);
      return { hash: "refresh", ts: 900 };
    }),
    settle: vi.fn(async (id: bigint): ReturnType<Client["settle"]> => {
      calls.push("settle " + id);
      return { hash: "settle", ts: 900, value: ["Deferred", ["Guard", 8]] };
    }),
    round_at: vi.fn().mockResolvedValueOnce({ state: ["Halt"], reasons: 8, price: 0n, timestamp: 600n })
      .mockResolvedValue(null),
  };
  return { client, calls, run: () => pass(client as unknown as Client, journal) };
}

it("refreshes and retries every bucket even after the window and across a mid-bucket cutoff", async () => {
  const { client, calls, run } = keeperFixture();
  const market = prediction(asset, 650n, ["Deferred", ["Guard", 8]]);
  market.spec.max_defer_secs = 18_000n;
  client.ids.markets = [2];
  client.assets = async () => [asset];
  client.market = async () => market;
  for (const t of [650, 710, 900, 960, 1200, 1500, 1560, 1620, 1680, 1740, 18_649, 18_650, 18_710, 18_900]) {
    client.server.getLatestLedger = async () => ({ closeTime: String(t) });
    client.refresh.mockImplementation(async () => {
      calls.push("refresh " + t);
      return { hash: "refresh", ts: t };
    });
    client.settle.mockImplementation(async () => {
      calls.push("settle " + t);
      return { hash: "settle", ts: t, value: ["Deferred", ["Guard", 8]] };
    });
    await run();
  }
  expect(calls).toEqual([650, 900, 1200, 1500, 18_649, 18_900].flatMap(t => ["refresh " + t, "settle " + t]));
});

it("settles in the next bucket after the final window round turns Normal", async () => {
  const { client, run } = keeperFixture();
  const market = prediction(asset, 300_000n, ["Open"]);
  market.spec.settle_window_secs = 900n;
  market.spec.max_defer_secs = 3600n;
  client.ids.markets = [2];
  client.assets = async () => [asset];
  client.market = async () => market;
  let t = 300_600;
  let normal = false;
  client.server.getLatestLedger = async () => ({ closeTime: String(t) });
  client.refresh.mockImplementation(async () => ({ hash: "refresh", ts: t }));
  client.settle.mockImplementation(async () => {
    market.status = normal ? ["Settled", ["No"], 99n] : ["Deferred", ["Guard", 8]];
    return { hash: "settle", ts: t, value: market.status };
  });
  await run();
  expect(market.status[0]).toBe("Deferred");
  t = 300_660;
  normal = true;
  await run();
  expect(client.settle).toHaveBeenCalledOnce();
  t = 300_900;
  await run();
  expect(market.status[0]).toBe("Settled");
  t = 301_200;
  await run();
  expect(client.settle).toHaveBeenCalledTimes(2);
  expect(client.refresh).toHaveBeenCalledTimes(3);
});

it("refreshes each registered asset once when all active markets are past their windows", async () => {
  const { client, run } = keeperFixture();
  client.ids.markets = [3];
  await run();
  await run();
  expect(client.refresh.mock.calls).toEqual([[asset], [["Other", "B"]]]);
});

it("does not resubmit an unconfirmed settlement in the same bucket after restart", async () => {
  const { client, run } = keeperFixture();
  client.ids.markets = [1];
  client.settle.mockRejectedValueOnce(new SubmitError("tx", "unconfirmed"));
  await expect(run()).rejects.toThrow("Pass incomplete");
  await pass(client as unknown as Client, new Journal(journal.root));
  expect(client.settle).toHaveBeenCalledOnce();
});

it("rechecks expiry if an earlier settlement confirms in the next bucket", async () => {
  const { client, calls, run } = keeperFixture();
  client.assets = async () => [asset];
  client.ids.markets = [2, 3];
  client.market = async id => id === 2n ? prediction(asset, 650n, ["Deferred", ["Guard", 8]]) :
    prediction(asset, 1200n, ["Open"]);
  client.settle.mockImplementation(async id => {
    calls.push("settle " + id);
    client.server.getLatestLedger = async () => ({ closeTime: "1201" });
    return { hash: "settle", ts: 1201, value: ["Deferred", ["Guard", 8]] };
  });
  await run();
  expect(calls).toEqual(["refresh RWA", "settle 2", "settle 3"]);
  await run();
  expect(client.settle).toHaveBeenCalledTimes(2);
});

it("leaves the guard history cutoff to the contract even for a late expiry in the bucket", () => {
  const m = prediction(asset, 899n, ["Deferred", ["Guard", 8]]);
  m.spec.max_defer_secs = 18_899n;
  expect(settleDue(m, 19_499n)).toBe(true);
  expect(settleDue(m, 19_500n)).toBe(true);
});

it("reuses a confirmed refresh and watches past expiry buckets inside the settle window", async () => {
  const { client, calls, run } = keeperFixture();
  const original = client.market;
  client.market = async id => {
    const market = await original(id);
    if (id === 3n) market.spec.settle_window_secs = 900n;
    return market;
  };
  journal.log({ role: "keeper", action: "refresh", asset, bucket: 3 });
  await run();
  expect(calls).toEqual(["settle 2", "settle 3", "refresh B", "settle 1"]);
  expect(client.round_at).toHaveBeenCalledWith(asset, 650n);
  expect(client.round_at).not.toHaveBeenCalledWith(["Other", "B"], 900n);
  expect(journal.events.filter(e => e.action === "expiry_round")).toMatchObject([
    { id: "2", reasonNames: ["NAV_STALE"], round: { state: ["Halt"], reasons: 8, price: "0", timestamp: "600" } },
    { id: "3", round: null },
  ]);
});

it("skips settlement on a failed guard refresh and continues with other assets", async () => {
  const { client, calls, run } = keeperFixture();
  client.refresh.mockRejectedValueOnce(new Error("refresh failed"));
  await expect(run()).rejects.toThrow("Pass incomplete");
  expect(calls).toEqual(["refresh B", "settle 1"]);
});

it("settles a market that reaches expiry on the refresh ledger", async () => {
  const { client, calls, run } = keeperFixture();
  client.ids.markets = [1];
  client.server.getLatestLedger = async () => ({ closeTime: "899" });
  await run();
  expect(calls).toEqual(["refresh RWA", "refresh B", "settle 1"]);
});

it("settles Sep40Only without a registered guard asset or guard history", async () => {
  const { client, calls, run } = keeperFixture();
  client.ids.markets = [1];
  client.assets = async () => [];
  const market = prediction(asset, 600n, ["Deferred", ["MissingPrice"]]);
  market.spec.oracle_kind = ["Sep40Only"];
  market.spec.oracle = "feed";
  client.market = async () => market;
  await run();
  await run();
  expect(calls).toEqual(["settle 1"]);
  expect(client.round_at).not.toHaveBeenCalled();
});

it("lets the contract void an unregistered asset and skips its terminal markets", async () => {
  const { client, calls, run } = keeperFixture();
  client.assets = async () => [];
  client.market = async id => prediction(asset, 600n, id === 1n ? ["Deferred", ["MissingStatus"]] :
    id === 2n ? ["Settled", ["No"], 80n] : ["Void"]);
  client.server.getLatestLedger = async () => ({ closeTime: "1800" });
  await run();
  expect(calls).toEqual(["settle 1"]);
});
