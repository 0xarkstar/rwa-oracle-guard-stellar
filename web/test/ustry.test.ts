import { Address, Networks, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mainnetRpcUrls, sources } from "../../shared/ustry";
import { loadUstry } from "../src/data/ustry";
import fixture from "./fixtures/ustry.json";

// Raw RPC answers captured from mainnet on 2026-12-22.
const answers: Record<string, Record<string, object>> = fixture.calls;
const [first, second] = mainnetRpcUrls;
type Request = { id: number; method: string; params: { transaction: string } };

let closeTime: string;
let closeTimes: Record<string, string>;
let reply: (url: string, contract: string, method: string) => object;
let delay: (url: string, signal: AbortSignal) => Promise<unknown> | undefined;
let sent: { url: string; method: string }[];

beforeEach(() => {
  closeTime = fixture.closeTime;
  closeTimes = {};
  reply = (_, contract, method) => ({ result: answers[contract][method] });
  delay = () => undefined;
  sent = [];
  vi.useFakeTimers({ now: Number(closeTime) * 1000, toFake: ["Date"] });
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const url = String(input).replace(/\/$/, "");
    const { id, method, params }: Request = JSON.parse(String(init.body));
    sent.push({ url, method });
    await delay(url, init.signal!);
    if (method === "getTransaction") return Response.json({ jsonrpc: "2.0", id, result: { status: "NOT_FOUND",
      latestLedger: fixture.latestLedger, latestLedgerCloseTime: closeTimes[url] ?? closeTime, oldestLedger: 1, oldestLedgerCloseTime: "1" } });
    const op = decode(params.transaction);
    return Response.json({ jsonrpc: "2.0", id, ...reply(url, op.contract, op.method) });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function decode(transaction: string) {
  const tx = TransactionBuilder.fromXDR(transaction, Networks.PUBLIC);
  const [op] = tx.operations;
  if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("Not a contract call");
  expect(tx.signatures).toHaveLength(0);
  const { contractAddress, functionName } = op.func.invokeContract;
  return { contract: Address.fromScAddress(contractAddress).toString(), method: functionName.toString() };
}

it("reads the three sources with their own time, age and link", async () => {
  const { market, redStone, publishedValue } = await loadUstry();
  expect(market).toMatchObject({ ok: true, value: {
    name: "Reflector DEX", quote: "USDC", timestamp: 1797973500, ageSecs: 227, stale: false,
    url: "https://stellar.expert/explorer/public/contract/" + sources.market.contract,
  } });
  expect(redStone).toMatchObject({ ok: true, value: { price: "1.084406", raw: 108440600000000n, quote: "USD", ageSecs: 33917, stale: false } });
  expect(publishedValue).toMatchObject({ ok: true, value: { price: "1.08444800287126", ageSecs: 527, stale: false } });
  expect(new Set(sent.map(s => s.method))).toEqual(new Set(["simulateTransaction", "getTransaction"]));
});

const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
const hang = (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

// This server answers every source with the RedStone price, which is nine hours older than the market price.
const outdated = (server: string) => (url: string, contract: string, method: string) =>
  ({ result: answers[url === server ? sources.redStone.contract : contract][method] });

it.each([
  ["stale and faster", 0, 300],
  ["stale and slower", 300, 0],
])("uses the newest price when the other server is %s", async (_, staleMs, freshMs) => {
  for (const [stale, fresh] of [[first, second], [second, first]]) {
    reply = outdated(stale);
    delay = url => wait(url === fresh ? freshMs : staleMs);
    expect((await loadUstry()).market).toMatchObject({ ok: true, value: { timestamp: 1797973500, stale: false } });
  }
});

it("waits longer than usual for the other server while the only price is stale", { timeout: 10_000 }, async () => {
  reply = outdated(first);
  delay = url => url === second ? wait(1_500) : undefined;
  expect((await loadUstry()).market).toMatchObject({ ok: true, value: { timestamp: 1797973500, stale: false } });
});

it("counts the age to the newest ledger when both servers have the same price and the clock is slow", async () => {
  vi.setSystemTime((Number(fixture.closeTime) - 86_400) * 1000);
  closeTimes = { [second]: String(Number(closeTime) + 600) };
  expect((await loadUstry()).market).toMatchObject({ ok: true, value: { ageSecs: 827 } });
});

it("loses only a moment to a server that never answers", async () => {
  for (const hanging of [first, second]) {
    delay = (url, signal) => url === hanging ? hang(signal) : undefined;
    const start = performance.now();
    expect(await loadUstry()).toMatchObject({ market: { ok: true }, redStone: { ok: true }, publishedValue: { ok: true } });
    expect(performance.now() - start).toBeLessThan(2_500);
  }
});

it("needs only one server that works", async () => {
  for (const down of [first, second]) {
    reply = (url, contract, method) => url === down
      ? { error: { code: -32600, message: "node is down" } } : { result: answers[contract][method] };
    expect(await loadUstry()).toMatchObject({ market: { ok: true }, redStone: { ok: true }, publishedValue: { ok: true } });
  }
});

it("says that a source is not available and keeps the others", async () => {
  reply = (_, contract, method) => contract === sources.publishedValue.contract
    ? { result: { error: "HostError", latestLedger: 1, events: [] } } : { result: answers[contract][method] };
  const read = await loadUstry();
  expect(read.publishedValue).toEqual({ ok: false, empty: false,
    reason: "Published value is not available: no public mainnet server returned a usable price" });
  expect(read).toMatchObject({ market: { ok: true }, redStone: { ok: true } });
});

it("marks an old price as stale and refuses one from the future", async () => {
  closeTime = String(1797973500 + 3601);
  expect((await loadUstry()).market).toMatchObject({ ok: true, value: { stale: true, ageSecs: 3601 } });
  closeTime = String(1797973500 - 1);
  vi.setSystemTime(Number(closeTime) * 1000);
  expect((await loadUstry()).market).toMatchObject({ ok: false });
});

// What the contract of the published value has answered since 23 December 2026: it works, but holds no price.
const holdsNothing = (contract: string, method: string) => contract === sources.publishedValue.contract && method === "lastprice"
  ? { result: { ...answers[contract][method], results: [{ auth: [], xdr: "AAAAAQ==" }] } } : { result: answers[contract][method] };

it("tells an empty contract from one that nobody could read", async () => {
  reply = (_, contract, method) => holdsNothing(contract, method);
  const read = await loadUstry();
  expect(read.publishedValue).toEqual({ ok: false, empty: true, reason: "Published value is not available: its contract on mainnet returns no price" });
  expect(read).toMatchObject({ market: { ok: true }, redStone: { ok: true } });
});

it("does not hold up the other prices for an empty contract and a server that never answers", async () => {
  reply = (_, contract, method) => holdsNothing(contract, method);
  for (const hanging of [first, second]) {
    delay = (url, signal) => url === hanging ? hang(signal) : undefined;
    const start = performance.now();
    expect(await loadUstry()).toMatchObject({ market: { ok: true }, redStone: { ok: true }, publishedValue: { ok: false, empty: true } });
    expect(performance.now() - start).toBeLessThan(2_500);
  }
});

it("does not let a price from the future beat a good one", async () => {
  // At its true time this market price is a second later than the ledgers of both servers.
  closeTime = String(1797973500 - 1);
  vi.setSystemTime(Number(closeTime) * 1000);
  for (const good of [first, second]) {
    reply = outdated(good);
    expect((await loadUstry()).market).toMatchObject({ ok: true, value: { timestamp: 1797939810 } });
  }
});

it("cancels the requests that are still open after the answer", async () => {
  const open: AbortSignal[] = [];
  delay = (url, signal) => {
    if (url !== second) return undefined;
    open.push(signal);
    return hang(signal);
  };
  await loadUstry();
  await wait(0);
  expect(open.length).toBeGreaterThan(0);
  expect(open.every(signal => signal.aborted)).toBe(true);
});

// The price in the fixture is 227 s old at the fixture's ledger.
const start = Number(fixture.closeTime), hour = 3600;
// Lets the waiting for a new ledger pass. `moves` are the servers whose ledgers go on.
async function loadWhile(clockSecs: number, ledgers: Record<string, number>, moves: string[]) {
  vi.useFakeTimers({ now: clockSecs * 1000, toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  closeTimes = Object.fromEntries(Object.entries(ledgers).map(([url, time]) => [url, String(time)]));
  let done = false;
  const found = loadUstry().finally(() => { done = true; });
  while (!done) {
    await vi.advanceTimersByTimeAsync(1000);
    for (const url of moves) closeTimes[url] = String(Number(closeTimes[url]) + 1);
    await new Promise(next => setImmediate(next));
  }
  const { market } = await found;
  if (!market.ok) throw new Error(market.reason);
  return market.value;
}

it("follows the servers when only the visitor's clock is ahead", async () => {
  const { ageSecs, stale } = await loadWhile(start + hour, { [first]: start, [second]: start }, [first, second]);
  expect(ageSecs).toBeGreaterThanOrEqual(227);
  expect(ageSecs).toBeLessThan(260);
  expect(stale).toBe(false);
});

it("follows the servers at once when the visitor's clock is slow", async () => {
  vi.setSystemTime((start - 24 * hour) * 1000);
  expect((await loadUstry()).market).toMatchObject({ ok: true, value: { ageSecs: 227, stale: false } });
});

it("asks the server that goes on when the other has stopped, also with a wrong clock", async () => {
  for (const ahead of [0, hour]) {
    const { ageSecs, stale } = await loadWhile(start + 3 * hour + ahead, { [first]: start, [second]: start + 3 * hour }, [second]);
    expect(ageSecs).toBeGreaterThanOrEqual(227 + 3 * hour);
    expect(ageSecs).toBeLessThan(260 + 3 * hour);
    expect(stale).toBe(true);
  }
});

it("counts to the visitor's clock when both servers have stopped", async () => {
  // At the same ledger, and at different ones.
  for (const other of [start, start + hour]) {
    const { ageSecs, stale } = await loadWhile(start + 3 * hour, { [first]: start, [second]: other }, []);
    expect(ageSecs).toBeGreaterThanOrEqual(227 + 3 * hour);
    expect(ageSecs).toBeLessThan(260 + 3 * hour);
    expect(stale).toBe(true);
  }
});

// MAINNET_LIVE=1 npm --prefix web test -- ustry --disable-console-intercept
it.runIf(process.env.MAINNET_LIVE)("reads the real sources from public servers", { timeout: 60_000 }, async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const url of mainnetRpcUrls) {
    const read = await loadUstry([new rpc.Server(url, { timeout: 10_000 })]);
    console.log(url, read);
    expect(read).toMatchObject({ market: { ok: true }, redStone: { ok: true } });
    // The contract of the published value can be empty, which is an answer too.
    expect(read.publishedValue.ok || read.publishedValue.empty).toBe(true);
  }
});
