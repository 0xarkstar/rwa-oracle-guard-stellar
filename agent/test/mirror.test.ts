import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { nativeToScVal as sc, Networks, scValToNative, SorobanDataBuilder, TransactionBuilder, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mainnetRpcUrls, sources, readSource, ustry, type Reading, type SourceKey } from "../../shared/ustry.js";
import { SubmitError, type Client } from "../src/client.js";
import { deployment } from "../src/config.js";
import { readMainnet, simulator } from "../src/mainnet.js";
import { mirror } from "../src/mirror.js";
import { Journal } from "../src/state.js";
import { price as encodePrice } from "../src/wire.js";
import { deploymentFile } from "./fixtures/deployment.js";

const now = 1_797_973_472n;
// Read on mainnet on 2026-12-22 at 21:04 UTC.
const market = { price: 108304283486373n, timestamp: 1_797_973_200n };
const publishedValue = { price: 108444800287126n, timestamp: 1_797_973_200n };

let journal: Journal;
beforeEach(() => { journal = new Journal(pathToFileURL(mkdtempSync(tmpdir() + "/mirror-") + "/")); });
afterEach(() => rmSync(journal.root, { recursive: true }));

function fixture() {
  const mainnet: Record<string, Reading | Error> = { market, publishedValue };
  const feeds: Record<string, Reading | null> = { M: null, V: null };
  const client = {
    ids: { mirror: { market: "M", publishedValue: "V" } as { market: string; publishedValue: string } | undefined },
    server: { getLatestLedger: async () => ({ closeTime: String(now) }) },
    feed_price: async (id: string) => feeds[id],
    set_mirror: vi.fn(async (id: string, data: Reading) => {
      feeds[id] = data;
      return { hash: "tx-" + id, value: undefined, ts: Number(now) };
    }),
  };
  const read = vi.fn(async (key: SourceKey) => {
    const answer = mainnet[key];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { mainnet, feeds, client, read, run: () => mirror(client as unknown as Client, journal, read) };
}

it("copies both values with the sources' own timestamps, then waits for a change", async () => {
  const { client, run } = fixture();
  expect(await run()).toBe(true);
  expect(client.set_mirror.mock.calls).toEqual([["M", market], ["V", publishedValue]]);
  expect(journal.events).toMatchObject([
    { role: "reporter", action: "mirror_market", tx: "tx-M", result: "ok", observed: "108304283486373 at 1797973200" },
    { role: "reporter", action: "mirror_publishedValue", tx: "tx-V", result: "ok" },
  ]);
  expect(await run()).toBe(true);
  expect(client.set_mirror).toHaveBeenCalledTimes(2);
});

it.each([
  ["a move of 1 bp", { ...market, price: market.price * 10_000n / 10_001n - 1n }, 1],
  ["a smaller move", { ...market, price: market.price + 1n }, 0],
  ["300 seconds", { ...market, timestamp: market.timestamp - 300n }, 1],
  ["299 seconds", { ...market, timestamp: market.timestamp - 299n }, 0],
])("decides on %s", async (_, feed, writes) => {
  const { feeds, client, run } = fixture();
  feeds.M = feed;
  feeds.V = publishedValue;
  expect(await run()).toBe(true);
  expect(client.set_mirror).toHaveBeenCalledTimes(writes);
  if (writes) expect(feeds.M).toEqual(market);
});

it.each([
  ["not_positive", { ...market, price: 0n }],
  ["future", { ...market, timestamp: now + 1n }],
  ["stale", { ...market, timestamp: now - 3601n }],
])("refuses a %s source, logs why and still keeps the other feed", async (result, bad) => {
  const { mainnet, client, run } = fixture();
  mainnet.market = bad;
  expect(await run()).toBe(false);
  expect(client.set_mirror.mock.calls.map(([id]) => id)).toEqual(["V"]);
  expect(journal.events[0]).toMatchObject({ action: "mirror_market", result, tx: null, observed: `${bad.price} at ${bad.timestamp}` });
});

it("refuses a source that is behind the feed", async () => {
  const { feeds, client, run } = fixture();
  feeds.M = { price: 2n * market.price, timestamp: market.timestamp + 1n };
  expect(await run()).toBe(false);
  expect(client.set_mirror.mock.calls.map(([id]) => id)).toEqual(["V"]);
  expect(journal.events[0]).toMatchObject({ action: "mirror_market", result: "older" });
});

it("survives an unreachable source and a failed transaction", async () => {
  const { mainnet, client, run } = fixture();
  mainnet.market = new Error("down");
  client.set_mirror.mockRejectedValueOnce(new SubmitError("lost", "unconfirmed"));
  expect(await run()).toBe(false);
  expect(journal.events.map(e => [e.action, e.tx, e.result])).toEqual([
    ["check_mirror_market", null, "error"],
    ["mirror_publishedValue", "lost", "unconfirmed"], ["check_mirror_publishedValue", null, "error"],
  ]);
});

it("does nothing without configured feeds and rejects half a configuration", async () => {
  const { client, read, run } = fixture();
  client.ids.mirror = undefined;
  expect(await run()).toBe(true);
  expect(read).not.toHaveBeenCalled();

  const file = new URL("testnet.json", journal.root);
  const write = (mirror: object) => writeFileSync(file, JSON.stringify({ ...deploymentFile, mirror }));
  write({ market: "M", publishedValue: "V" });
  expect(deployment(file).mirror).toEqual({ market: "M", publishedValue: "V" });
  write({ market: "M" });
  expect(() => deployment(file)).toThrow("mirror.publishedValue");
});

it("loses only seconds when the mainnet servers accept a request and never answer", { timeout: 20_000 }, async () => {
  let asked = 0;
  const hanging = createServer(() => { asked++; });
  await new Promise<void>(done => hanging.listen(0, "127.0.0.1", done));
  const real = fetch, local = `http://127.0.0.1:${(hanging.address() as AddressInfo).port}`;
  vi.stubGlobal("fetch", (_: unknown, init: RequestInit) => real(local, init));
  try {
    const { client } = fixture();
    const start = performance.now();
    expect(await mirror(client as unknown as Client, journal)).toBe(false);
    expect(performance.now() - start).toBeLessThan(7_000);
    expect(asked).toBeGreaterThanOrEqual(4);
    expect(client.set_mirror).not.toHaveBeenCalled();
    expect(journal.events.map(e => e.action)).toEqual(["check_mirror_market", "check_mirror_publishedValue"]);
  } finally {
    vi.unstubAllGlobals();
    hanging.closeAllConnections();
    hanging.close();
  }
});

function rpcServer(answers: Record<string, xdr.ScVal>) {
  const calls: unknown[] = [];
  return { calls, simulateTransaction: async (tx: Transaction) => {
    const op = tx.operations[0];
    if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw Error();
    const { functionName, args } = op.func.invokeContract;
    calls.push([functionName.toString(), ...args.map(scValToNative)]);
    return { transactionData: {}, result: { retval: answers[functionName.toString()] } };
  } };
}
const read = (answers: Record<string, xdr.ScVal>) => {
  const server = rpcServer(answers);
  return { calls: server.calls, value: readSource(sources.redStone,
    simulator(server as unknown as Parameters<typeof simulator>[0])) };
};
const u32 = (n: number) => sc(n, { type: "u32" });

it("asks for the USTRY token and scales the source's decimals to 14", async () => {
  const last = encodePrice({ price: 108440600n, timestamp: 1_797_939_810n });
  const { calls, value } = read({ lastprice: last, decimals: u32(8) });
  expect(await value).toEqual({ price: 108440600000000n, timestamp: 1_797_939_810n });
  expect(calls).toEqual([["lastprice", ["Stellar", ustry]], ["decimals"]]);
  expect(await read({ lastprice: last, decimals: u32(16) }).value).toMatchObject({ price: 1084406n });
});

it("rejects a source without a price", async () => {
  await expect(read({ lastprice: sc(null), decimals: u32(14) }).value).rejects.toThrow("no price");
});

type Behaviour = { ms: number; reading?: Reading } | "hangs";
function mainnetServers(...behaviours: Behaviour[]) {
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const behaviour = behaviours[mainnetRpcUrls.indexOf(String(input).replace(/\/$/, ""))];
    if (behaviour === "hangs") {
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    await new Promise(done => setTimeout(done, behaviour.ms));
    const { id, params } = JSON.parse(String(init.body));
    if (!behaviour.reading) return Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "down" } });
    const [op] = TransactionBuilder.fromXDR(params.transaction, Networks.PUBLIC).operations;
    if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw Error();
    const value = op.func.invokeContract.functionName.toString() === "decimals" ? u32(14) : encodePrice(behaviour.reading);
    return Response.json({ jsonrpc: "2.0", id, result: { latestLedger: 1, minResourceFee: "1",
      transactionData: new SorobanDataBuilder().build().toXDR("base64"), results: [{ auth: [], xdr: value.toXDR("base64") }] } });
  });
}
const old = { price: market.price - 5n, timestamp: market.timestamp - 7_200n };
const future = { price: 2n * market.price, timestamp: BigInt(Math.floor(Date.now() / 1000)) + 3_600n };

it.each<[string, Behaviour, Behaviour]>([
  ["the other server is stale but faster", { ms: 0, reading: old }, { ms: 300, reading: market }],
  ["the other server is stale and slower", { ms: 0, reading: market }, { ms: 300, reading: old }],
  ["the other server's price is from the future", { ms: 0, reading: future }, { ms: 100, reading: market }],
  ["the other server's price is zero", { ms: 0, reading: { ...market, price: 0n, timestamp: market.timestamp + 1n } }, { ms: 100, reading: market }],
  ["the other server answers with an error", { ms: 0 }, { ms: 100, reading: market }],
  ["the other server never answers", "hangs", { ms: 0, reading: market }],
])("reads the newest price when %s", { timeout: 15_000 }, async (_, one, two) => {
  try {
    for (const order of [[one, two], [two, one]]) {
      mainnetServers(...order);
      const start = performance.now();
      expect(await readMainnet("market")).toEqual(market);
      expect(performance.now() - start).toBeLessThan(5_500);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("hands on a price from the future when there is no other, so that the refusal is logged", async () => {
  mainnetServers({ ms: 0, reading: future }, { ms: 0 });
  try {
    expect(await readMainnet("market")).toEqual(future);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("fails when every mainnet server fails", async () => {
  mainnetServers({ ms: 0 }, { ms: 0 });
  try {
    await expect(readMainnet("market")).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});

// MAINNET_LIVE=1 npm --prefix agent test -- mirror --disable-console-intercept
it.runIf(process.env.MAINNET_LIVE)("reads the three real sources", { timeout: 60_000 }, async () => {
  for (const key of ["market", "redStone", "publishedValue"] as const) {
    const { price, timestamp } = await readMainnet(key);
    console.log(new Date().toISOString(), key, sources[key].contract, String(price), new Date(Number(timestamp) * 1000).toISOString());
    expect(price).toBeGreaterThan(10n ** 14n);
  }
});
