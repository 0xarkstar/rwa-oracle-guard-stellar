import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Account, Asset as Token, Keypair, type Transaction } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SubmitError, type Challenge, type Client } from "../src/client.js";
import { navFindings, type Price, type Report } from "../src/detect.js";
import { challengeLive } from "../src/live.js";
import { accrued, boundedNav, issuerNav, operate, tradeOperations } from "../src/operator.js";
import { Journal } from "../src/state.js";
import { commitment, type Asset, type Claim } from "../src/wire.js";

const usd = 10n ** 14n;
const now = 1_000_000n;
const limits = { expected_daily_accrual_bps: 1, jump_tolerance_bps: 20, max_age_secs: 345_600n };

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
    trades: [] as object[], xlm: {} as Record<string, string>, friendbot: [] as string[], issuerCalls: 0,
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
      getLatestLedger: async () => ({ closeTime: String(now) }),
      getAccount: async (id: string) => new Account(id, "1"),
      sendTransaction: vi.fn(async (_: Transaction): Promise<object> => ({ status: "PENDING" })),
      getTransaction: vi.fn(async () => ({ status: "SUCCESS", createdAt: Number(now) })),
    },
    inputs: async ([, id]: Asset) => ({
      config: { thresholds: { min_trades_24h: 2, min_volume_24h_usd: usd }, nav: { ...limits,
        publishers: (id === "ustry" ? [keys.navPublisher, keys.navPublisher2] : [keys.navPublisher]).map(k => k.publicKey()) } },
      nav: data.navs[id],
      navBounds: async () => ({ anchor: data.navs[id], latest: data.navs[id] }),
    }),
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

it("publishes one accrued NAV from both publishers at three quarters of the age limit", async () => {
  const { data, client, keys, run } = fixture();
  data.navs.ustry = { price: usd, timestamp: now - 259_199n };
  await run();
  expect(client.publish_nav).not.toHaveBeenCalled();
  data.navs.ustry = { price: usd, timestamp: now - 259_200n };
  await run();
  const expected = { price: usd + 3n * usd / 10_000n, timestamp: now };
  expect(client.publish_nav.mock.calls.map(([a, p, k]) => [a[1], p, k])).toEqual([
    ["ustry", expected, keys.navPublisher], ["ustry", expected, keys.navPublisher2],
  ]);
  await run();
  expect(client.publish_nav).toHaveBeenCalledTimes(2);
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
    server: { getLatestLedger: async () => ({ sequence: 5, closeTime: "20" }) },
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
  return { client, run: () => challengeLive(client as unknown as Client, journal, asset, 100n, journal.root) };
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
