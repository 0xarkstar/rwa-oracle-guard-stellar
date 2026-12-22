import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Account, Asset as Token, Keypair, type Transaction } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SubmitError, type Challenge, type Client } from "../src/client.js";
import { navFindings, type Price, type Report } from "../src/detect.js";
import { challengeLive } from "../src/live.js";
import { accrued, boundedNav, issuerNav, operate, tradeOperations } from "../src/operator.js";
import { scheduledNav } from "../src/schedule.js";
import { Journal } from "../src/state.js";
import { commitment, type Asset, type Claim } from "../src/wire.js";

const usd = 10n ** 14n;
const now = 1_000_000n;
const thresholds = { min_trades_24h: 2, min_volume_24h_usd: usd, nav_dev_halt_bps: 300 };
const limits = { expected_daily_accrual_bps: 1, jump_tolerance_bps: 20, nav_agree_bps: 10, max_age_secs: 345_600n };

let journal: Journal;
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  journal = new Journal(pathToFileURL(mkdtempSync(tmpdir() + "/operator-") + "/"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(journal.root, { recursive: true });
});

const roles = ["agent", "marketMaker", "attester", "trader", "navPublisher", "navPublisher2"] as const;
function fixture() {
  const keys = Object.fromEntries(roles.map(r => [r, Keypair.random()])) as Record<typeof roles[number], Keypair>;
  const issuer = Keypair.random().publicKey();
  const nav = (price: bigint): Price => ({ price, timestamp: now - 1000n });
  const data = {
    navs: { ustry: nav(usd), cetes: nav(usd) } as Record<string, Price>, cost: "1.00" as unknown,
    median: usd as bigint | null,
    trades: [] as object[], xlm: {} as Record<string, string>, friendbot: [] as string[], issuerCalls: 0, now,
  };
  const trade = (age: number, amount = "1.0000000") => ({ id: String(age),
    ledger_close_time: new Date((Number(now) - age) * 1000).toISOString(),
    base_account: "maker", counter_account: "trader", base_amount: amount, counter_amount: amount });
  data.trades = [trade(100), trade(100)];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(input);
    const page = (records: object[]) => Response.json({ _embedded: { records }, _links: { next: { href: "/none?cursor=1" } } });
    if (url.host === "api.etherfuse.com") {
      data.issuerCalls++;
      return Response.json({ bond_symbol: "CETES", currency: "MXN", bond_cost_in_fiat: data.cost });
    }
    if (url.host === "friendbot.stellar.org") {
      data.friendbot.push(url.searchParams.get("addr")!);
      return Response.json({});
    }
    if (url.pathname === "/") return Response.json({ history_latest_ledger_closed_at: new Date(Number(now) * 1000).toISOString() });
    if (url.pathname === "/order_book") return Response.json({ bids: [], asks: [] });
    if (url.pathname === "/trades") return page(url.searchParams.has("cursor") ? [] : data.trades);
    if (url.pathname.endsWith("/offers")) return page([]);
    const account = url.pathname.split("/").at(-1)!;
    if (url.pathname.startsWith("/accounts/")) return Response.json({ id: account, account_id: account, sequence: "1", _links: {},
      balances: [{ asset_type: "native", balance: data.xlm[account] ?? "9000.0" }] });
    return page([]);
  });
  const client = {
    ids: { horizonUrl: "https://example.invalid", assets: { tUSTRY: { issuer, sacId: "ustry" }, tUSDC: { issuer } }, cetes: "cetes" },
    server: {
      getLatestLedger: async () => ({ closeTime: String(data.now) }),
      getAccount: async (id: string) => new Account(id, "1"),
      sendTransaction: vi.fn(async (_: Transaction): Promise<object> => ({ status: "PENDING" })),
      getTransaction: vi.fn(async () => ({ status: "SUCCESS", createdAt: Number(now) })),
    },
    inputs: async ([, id]: Asset) => ({
      config: { thresholds, nav: { ...limits,
        publishers: (id === "ustry" ? [keys.navPublisher, keys.navPublisher2] : [keys.navPublisher]).map(k => k.publicKey()) } },
      nav: data.navs[id],
      navBounds: async () => ({ anchor: data.navs[id], latest: data.navs[id] }),
    }),
    // Half a USD per unit of the NAV quote.
    evaluate: async ([, id]: Asset) => ({ median: data.median && data.median / 2n, nav_usd: data.navs[id].price / 2n }),
    publish_nav: vi.fn(async ([, id]: Asset, price: Price, _: Keypair) => {
      data.navs[id] = price;
      return { hash: "nav", value: undefined, ts: Number(now) };
    }),
  };
  return { data, keys, client, trade, run: () => operate(client as unknown as Client, new Journal(journal.root), keys) };
}

it("does nothing while NAVs, trades and balances have room", async () => {
  const { data, client, run } = fixture();
  expect(await run()).toBe(true);
  expect(client.publish_nav).not.toHaveBeenCalled();
  expect(client.server.sendTransaction).not.toHaveBeenCalled();
  expect(data.friendbot).toEqual([]);
});

it("publishes the scheduled NAV from both publishers at three quarters of the age limit", async () => {
  const { data, client, keys, run } = fixture();
  data.navs.ustry = { price: usd, timestamp: now - 259_199n };
  await run();
  expect(client.publish_nav).not.toHaveBeenCalled();
  data.navs.ustry = { price: usd, timestamp: now - 259_200n };
  await run();
  const expected = { price: scheduledNav(now), timestamp: now };
  expect(client.publish_nav.mock.calls.map(([a, p, k]) => [a[1], p, k])).toEqual([
    ["ustry", expected, keys.navPublisher], ["ustry", expected, keys.navPublisher2],
  ]);
  await run();
  expect(client.publish_nav).toHaveBeenCalledTimes(2);
});

it("computes the schedule from its own anchor and growth", () => {
  const schedule = { price: usd, timestamp: now, dailyBps: 1 };
  expect(scheduledNav(now + 259_200n, schedule)).toBe(usd + 3n * usd / 10_000n);
  expect(scheduledNav(now - 1n, schedule)).toBe(usd);
  expect(scheduledNav(now)).toBe(usd);
});

it("votes its schedule and logs an accepted NAV outside the agreement band once an hour", async () => {
  const { data, client, run } = fixture();
  data.navs.ustry = { price: usd + usd / 1000n, timestamp: now };
  await run();
  const logged = () => new Journal(journal.root).events.filter(e => e.action === "compare_nav");
  expect(logged()).toEqual([]);
  data.navs.ustry = { price: usd + usd / 1000n + 1n, timestamp: now };
  await run();
  await run();
  expect(logged()).toMatchObject([{ role: "operator", result: "disagrees", observed: String(usd + usd / 1000n + 1n) }]);
  data.navs.ustry = { price: 2n * usd, timestamp: now - 259_200n };
  await run();
  expect(client.publish_nav.mock.calls.map(([, p]) => p.price)).toEqual([usd, usd]);
});

it.each(["accepted NAV", "schedule"])("keeps a thief voting ten basis points above the %s within one step", async target => {
  const { data, client, keys, run } = fixture();
  let batch = new Map<string, Price>();
  // The guard adopts the median of two votes that differ by at most 0.1% of the lower one.
  const vote = (publisher: string, price: Price) => {
    batch.set(publisher, price);
    if (batch.size < 2) return;
    const [low, high] = [...batch.values()].sort((a, b) => a.price < b.price ? -1 : 1);
    batch = new Map();
    if ((high.price - low.price) * 1000n > low.price) return;
    const timestamp = low.timestamp < high.timestamp ? low.timestamp : high.timestamp;
    data.navs.ustry = { price: (low.price + high.price) / 2n, timestamp };
  };
  client.publish_nav.mockImplementation(async ([, id], price, key) => {
    if (id === "ustry") vote(key.publicKey(), price);
    return { hash: "nav", value: undefined, ts: Number(data.now) };
  });
  let highest = 0n;
  for (let round = 0; round < 30; round++) {
    data.now += 259_200n;
    data.navs.cetes = { price: usd, timestamp: data.now };
    const base = target === "schedule" ? scheduledNav(data.now) : data.navs.ustry.price;
    vote(keys.navPublisher2.publicKey(), { price: base + base / 1000n, timestamp: data.now - 1n });
    await run();
    if (data.navs.ustry.price > highest) highest = data.navs.ustry.price;
  }
  expect(highest).toBe(usd + usd / 2000n);
});

it("moves the CETES NAV to the issuer price in steps inside the guard bound, polling hourly", async () => {
  const { data, client, run } = fixture();
  data.cost = "1.01";
  await run();
  const [[a, step, key]] = client.publish_nav.mock.calls;
  expect(a[1]).toBe("cetes");
  expect(key).toBeDefined();
  expect(step.price).toBe(usd + usd * (1000n + 20n * 86_400n) / 864_000_000n);
  await run();
  expect(client.publish_nav).toHaveBeenCalledOnce();
  expect(data.issuerCalls).toBe(1);
});

it.each([undefined, "", "-1", "0", "1e3"])("rejects the issuer price %s", async cost => {
  const { data, client, run } = fixture();
  data.cost = cost;
  await expect(issuerNav()).rejects.toThrow("Unexpected issuer price");
  expect(await run()).toBe(false);
  expect(client.publish_nav).not.toHaveBeenCalled();
});

it("falls back to the configured accrual when CETES is due and the issuer is unavailable", async () => {
  const { data, client, run } = fixture();
  data.cost = undefined;
  data.navs.cetes = { price: usd, timestamp: now - 259_200n };
  await run();
  expect(client.publish_nav.mock.calls.map(([a, p]) => [a[1], p.price])).toEqual([["cetes", usd + 3n * usd / 10_000n]]);
});

it.each([["1.0301", usd], ["0.9699", usd], ["12.00", usd], ["1.04", null]] as const)(
  "ignores the issuer price %s that neither the NAV nor the market %s supports", async (cost, median) => {
    const { data, client, run } = fixture();
    Object.assign(data, { cost, median });
    expect(await run()).toBe(true);
    await run();
    expect(client.publish_nav).not.toHaveBeenCalled();
    expect(data.issuerCalls).toBe(1);
    const events = new Journal(journal.root).events.filter(e => e.action === "read_issuer_nav");
    expect(events).toMatchObject([{ role: "operator", result: "implausible", observed: String(BigInt(cost.replace(".", "")) * 10n ** BigInt(14 - cost.split(".")[1].length)) }]);
  });

it("publishes the accrual instead of an implausible issuer price when CETES is due", async () => {
  const { data, client, run } = fixture();
  data.cost = "1.50";
  data.navs.cetes = { price: usd, timestamp: now - 259_200n };
  await run();
  expect(client.publish_nav.mock.calls.map(([a, p]) => [a[1], p.price])).toEqual([["cetes", usd + 3n * usd / 10_000n]]);
});

it.each([["1.03", usd], ["1.10", usd * 11n / 10n]] as const)(
  "follows the issuer price %s when the NAV or the market %s supports it", async (cost, median) => {
    const { data, client, run } = fixture();
    Object.assign(data, { cost, median });
    await run();
    expect(client.publish_nav).toHaveBeenCalledOnce();
  });

it("bounds a NAV against both checkpoints exactly as the watcher and the guard do", () => {
  const anchor = { price: usd, timestamp: now - 86_400n };
  const latest = { price: usd + usd / 1000n, timestamp: now };
  for (const target of [2n * usd, usd / 2n]) {
    const price = boundedNav(target, { anchor, latest }, limits, now);
    const misreport = (p: bigint) => [anchor, latest].some(from => navFindings(from, { price: p, timestamp: now }, 1, 20).length);
    expect(misreport(price)).toBe(false);
    expect(misreport(price + (target > usd ? 1n : -1n))).toBe(true);
  }
  expect(accrued({ price: usd, timestamp: now - 43_200n }, 1, now)).toBe(usd + usd / 20_000n);
});

it.each(["ok", "unconfirmed"])("sends one trade batch for one need when the first is %s", async result => {
  const { data, client, trade, run } = fixture();
  data.trades = [trade(100), trade(22 * 3600)];
  if (result === "unconfirmed") client.server.sendTransaction.mockRejectedValueOnce(new Error("offline"));
  expect(await run()).toBe(result === "ok");
  await run();
  expect(client.server.sendTransaction).toHaveBeenCalledOnce();
  const [tx] = client.server.sendTransaction.mock.calls[0];
  expect(tx.operations.filter(op => op.type === "pathPaymentStrictReceive")).toHaveLength(2);
  expect(tx.signatures).toHaveLength(2);
});

it("retries a definitely rejected trade batch", async () => {
  const { data, client, run } = fixture();
  data.trades = [];
  client.server.sendTransaction.mockResolvedValueOnce({ status: "ERROR" });
  expect(await run()).toBe(false);
  expect(await run()).toBe(true);
  expect(client.server.sendTransaction).toHaveBeenCalledTimes(2);
});

it("continues after a failed step and reports it without throwing", async () => {
  const { data, client, run } = fixture();
  data.trades = [];
  data.cost = "1.01";
  data.navs.ustry = { price: usd, timestamp: now - 300_000n };
  client.server.sendTransaction.mockResolvedValueOnce({ status: "ERROR" });
  client.publish_nav.mockRejectedValueOnce(new SubmitError("bad", "failed"));
  expect(await run()).toBe(false);
  expect(client.publish_nav.mock.calls.map(([a]) => a[1])).toEqual(["ustry", "cetes"]);
});

it("tops up only accounts below the XLM floor", async () => {
  const { data, keys, run } = fixture();
  data.xlm[keys.trader.publicKey()] = "999.9";
  await run();
  expect(data.friendbot).toEqual([keys.trader.publicKey()]);
});

it("restores only consumed maker quotes and trades both ways at the best quotes", () => {
  const issuer = Keypair.random().publicKey();
  const maker = Keypair.random().publicKey();
  const trader = Keypair.random().publicKey();
  const [base, counter] = [new Token("tUSTRY", issuer), new Token("tUSDC", issuer)];
  const offer = (id: number, code: string, amount: string, n: number, d: number) =>
    ({ id, amount, price_r: { n, d }, selling: { asset_code: code } });
  const offers = [offer(1, "tUSTRY", "4.0000000", 101, 100), offer(2, "tUSDC", "3.9600000", 100, 99),
    offer(3, "tUSTRY", "5.0000000", 102, 100), offer(4, "tUSDC", "4.9000000", 100, 98)];
  expect(tradeOperations(offers, maker, trader, base, counter)).toHaveLength(4);
  expect(tradeOperations([], maker, trader, base, counter)).toHaveLength(6);
});

const asset: Asset = ["Stellar", "CDPO7ZDNH7U72EMQSIHI3VK2UJB2PID4QIWZ3S7K73UWFX6J2GASTHIO"];
const who = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
function challenger(storedState: Report["state"][0], liveState: Report["state"][0], outcome: "Accepted" | "Rejected" = "Accepted") {
  const report = (state: Report["state"][0]) => ({ state: [state], reasons: state === "Normal" ? 0 : 2, price: usd, timestamp: 300n });
  const record = { asset, challenger: who, commitment: Buffer.alloc(32), ledger: 1, committed_at: 10n, revealed_at: 0n,
    bond: 100n, disputer: null, caution: false, phase: ["Committed"], claim: ["Hidden"] } as unknown as Challenge;
  let stored = report(storedState);
  const windows = { reveal_min_ledgers: 1, reveal_max_secs: 600n, dispute_window_secs: 300n };
  const client = {
    who, ids: { guard: "guard", challenge: "challenge" },
    server: { getLatestLedger: async () => ({ sequence: 5, closeTime: "20" }),
      getTransaction: vi.fn(async (_: string) => ({ status: "NOT_FOUND" })) },
    status: async () => stored, evaluate: async () => report(liveState),
    challenges: async () => ({ windows, last: 1n }), open_count: async () => 0, required_bond: async () => 100n,
    commitment_of: async (a: Asset, c: Claim, s: Uint8Array) => commitment(a, c, s, who),
    commit: vi.fn(async (_: Asset, digest: Uint8Array, _bond: bigint, save: (tx: string) => void) => {
      save("commit");
      record.commitment = digest;
      return { hash: "commit", value: 1n, ts: 10 };
    }),
    get: async () => record,
    reveal: vi.fn(async () => {
      record.phase = [outcome];
      record.revealed_at = 20n;
      stored = report(liveState);
      return { hash: "reveal", ts: 20 };
    }),
    accepted: async () => ({ reward: 50n, tx: "reveal" }), claimable: async () => 150n,
  };
  return { client, record, run: () => challengeLive(client as unknown as Client, journal, asset, 100n, journal.root) };
}

it.each([["Normal", "Normal"], ["Caution", "Caution"], ["Halt", "Normal"]] as const)(
  "refuses a live challenge when stored is %s and live is %s", async (stored, live) => {
    const { client, run } = challenger(stored, live);
    await expect(run()).rejects.toThrow("not stricter");
    expect(client.commit).not.toHaveBeenCalled();
    expect(readdirSync(journal.root)).not.toContain("runs");
  });

it("records a mismatch the contract accepted inside the reveal transaction", async () => {
  const { path, record } = await challenger("Normal", "Halt").run();
  expect(record.status).toBe("complete");
  expect(JSON.parse(readFileSync(new URL(path, journal.root), "utf8"))).toMatchObject({
    challenges: [{ id: "1", bond: "100", outcome: "Accepted", reward: "50",
      transactions: { commit: "commit", reveal: "reveal", outcome: "reveal" } }],
    guard: { before: { state: "Normal" }, live: { state: "Halt" }, after: { state: "Halt" } },
  });
});

it("marks a claim the contract did not accept as incomplete", async () => {
  const { record } = await challenger("Normal", "Halt", "Rejected").run();
  expect(record).toMatchObject({ status: "incomplete", challenges: [{ outcome: "Rejected" }] });
});

const salt = Buffer.alloc(32, 1);
const crashed = { kind: "LiveStateMismatch" as const, hash: "ab".repeat(32) };
const reserved = () => {
  const digest = commitment(asset, crashed, salt, who);
  journal.reserve({ ...crashed, salt: salt.toString("hex"), digest: digest.toString("hex"), tx: "crashed-tx" });
  return digest;
};

it("names a committed claim left by a crash instead of filing a second one", async () => {
  const { client, record, run } = challenger("Normal", "Halt");
  record.commitment = reserved();
  await expect(run()).rejects.toThrow(/Challenge 1 .*crashed-tx/);
  expect(client.commit).not.toHaveBeenCalled();
});

it.each(["Accepted", "Expired"] as const)("files again once the earlier claim is %s", async phase => {
  const { client, record, run } = challenger("Normal", "Halt");
  record.commitment = reserved();
  record.phase = [phase];
  client.commit.mockRejectedValueOnce(new SubmitError("new", "failed"));
  await expect(run()).rejects.toThrow("failed");
  expect(client.commit).toHaveBeenCalledOnce();
});

it("names a commit transaction that can still be confirmed after a crash", async () => {
  const { client, run } = challenger("Normal", "Halt");
  reserved();
  await expect(run()).rejects.toThrow("crashed-tx");
  expect(client.commit).not.toHaveBeenCalled();
  // Past the 180-second time bound the transaction can no longer land.
  const sent = Date.now() / 1000 - 400;
  utimesSync(new URL(`state/claims/${crashed.hash}.json`, journal.root), sent, sent);
  expect((await run()).record.status).toBe("complete");
});

it("files again when the earlier commit transaction failed", async () => {
  const { client, run } = challenger("Normal", "Halt");
  reserved();
  client.server.getTransaction.mockResolvedValueOnce({ status: "FAILED" });
  expect((await run()).record.status).toBe("complete");
});
