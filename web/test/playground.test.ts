import { Account, Address, SorobanDataBuilder, type rpc, type Transaction, xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deployment } from "../src/data/deployment";
import { attackPrice, AttackError, attackUrl, parsePrice } from "../src/data/playground";

const now = 1_800_000_000;
const usd = (cents: number) => BigInt(cents) * 10n ** 12n;
const symbol = (s: string) => xdr.ScVal.scvSymbol(s);
const i128 = (n: bigint) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: n >> 64n, lo: BigInt.asUintN(64, n) }));
const map = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.keys(fields).sort().map(key =>
  new xdr.ScMapEntry({ key: symbol(key), val: fields[key] })));
const answer = (state: string, reasons: number, price: bigint | null) => map({
  price: price === null ? xdr.ScVal.scvVoid() : i128(price), state: xdr.ScVal.scvVec([symbol(state)]),
  reasons: xdr.ScVal.scvU32(reasons), would_lend: i128(price === null ? 0n : price * 9n / 10n),
});
// What the contract returns for a price of 10.
const outcome = map({
  attack_price: i128(usd(1000)), nav: i128(usd(100)), collateral_factor_bps: xdr.ScVal.scvU32(9000),
  single_feed: map({ price: i128(usd(1000)), would_lend: i128(usd(900)) }),
  guard_without_nav: answer("Normal", 0, usd(1000)), guard_with_nav: answer("Halt", 0x4020, null),
  timestamp: xdr.ScVal.scvU64(BigInt(now)),
});

type Status = "SUCCESS" | "FAILED" | "NOT_FOUND";
let friendbot: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>;
let statuses: Status[];
let sent: Transaction[];
let ledgerTime: number;

function fakeServer() {
  return {
    getAccount: vi.fn(async (id: string) => new Account(id, "7")),
    getLatestLedger: vi.fn(async () => ({ closeTime: String(ledgerTime) }) as rpc.Api.GetLatestLedgerResponse),
    simulateTransaction: vi.fn(async () => ({
      _parsed: true, id: "1", latestLedger: 1, events: [], minResourceFee: "1000",
      transactionData: new SorobanDataBuilder().setResources(1000, 0, 100).setResourceFee(1000n),
      result: { auth: [], retval: outcome },
    }) as rpc.Api.SimulateTransactionResponse),
    sendTransaction: vi.fn(async (tx: Transaction) => {
      sent.push(tx);
      return { status: "PENDING" } as rpc.Api.SendTransactionResponse;
    }),
    getTransaction: vi.fn(async () => {
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
      ledgerTime += 5;
      return { status, ledger: 42, latestLedgerCloseTime: ledgerTime, returnValue: outcome } as rpc.Api.GetTransactionResponse;
    }),
  };
}
let server: ReturnType<typeof fakeServer>;

beforeEach(() => {
  vi.useFakeTimers();
  friendbot = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", friendbot);
  statuses = ["NOT_FOUND", "SUCCESS"];
  sent = [];
  ledgerTime = now;
  server = fakeServer();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function run(price = "10", steps: string[] = []) {
  const done = attackPrice(price, step => steps.push(step), server);
  done.catch(() => {});
  await vi.runAllTimersAsync();
  return done;
}
const problem = (error: unknown) => {
  expect(error).toBeInstanceOf(AttackError);
  const { problem, hash, message } = error as AttackError;
  return { problem, hash, message };
};

it("funds a new account, signs one call of the playground and decodes the answer", async () => {
  const steps: string[] = [];
  const result = await run("10", steps);
  expect(steps).toEqual(["funding", "simulating", "sending", "confirming"]);
  const [tx] = sent;
  const hash = Buffer.from(tx.hash()).toString("hex");
  expect(result).toEqual({
    hash, explorerUrl: attackUrl(hash), ledger: 42, ts: now, account: tx.source,
    attackPrice: "10.00", nav: "1.00", collateralFactor: 0.9,
    singleFeed: { price: "10.00", wouldLend: "9.00" },
    guardWithoutNav: { price: "10.00", state: "Normal", reasons: [], wouldLend: "9.00" },
    guardWithNav: { price: null, state: "Halt", reasons: ["NAV_DEVIATION", "FALLBACK_PRICE"], wouldLend: "0.00" },
  });
  expect(friendbot.mock.calls[0][0]).toBe("https://friendbot.stellar.org/?addr=" + tx.source);
  expect(tx.signatures).toHaveLength(1);
  // Ledger time and not the clock of the visitor.
  expect(tx.timeBounds?.maxTime).toBe(String(now + 60));
  const [operation] = tx.operations;
  if (operation.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("wrong call");
  const { contractAddress, functionName, args } = operation.func.value;
  expect(Address.fromScAddress(contractAddress).toString()).toBe(deployment.playground.contract);
  expect([String(functionName), args]).toEqual(["attack", [i128(usd(1000))]]);
});

it("uses another account each time", async () => {
  expect((await run()).account).not.toBe((await run()).account);
});

it.each(["", "0", "-1", "1000.01", "1e3", "abc", "0.000000000000001"])("refuses the price %j before any request", async price => {
  expect(problem(await run(price).catch(e => e)).problem).toBe("price");
  expect(friendbot).not.toHaveBeenCalled();
});

it("reads prices exactly", () => {
  expect([parsePrice("1000"), parsePrice(" 0.00000000000001 "), parsePrice("1.005")]).toEqual([usd(100_000), 1n, usd(100) + usd(1) / 2n]);
});

it("tells a Friendbot limit from other Friendbot trouble", async () => {
  friendbot.mockResolvedValueOnce(new Response("", { status: 429 }));
  expect(problem(await run().catch(e => e))).toMatchObject({ problem: "friendbot-limit", message: expect.stringContaining("limits") });
  friendbot.mockResolvedValueOnce(new Response("", { status: 502 }));
  expect(problem(await run().catch(e => e))).toMatchObject({ problem: "friendbot", message: expect.stringContaining("502") });
  friendbot.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  expect(problem(await run().catch(e => e)).problem).toBe("friendbot");
  expect(server.getAccount).not.toHaveBeenCalled();
});

it("waits until RPC knows the new account", async () => {
  server.getAccount.mockRejectedValueOnce(new Error("Account not found"));
  await run();
  expect(sent).toHaveLength(1);
});

it("sends nothing after a failed simulation", async () => {
  server.simulateTransaction.mockResolvedValue({
    _parsed: true, id: "1", latestLedger: 1, events: [], error: "HostError: Error(Contract, #1)\n\nEvent log: ...",
  });
  expect(problem(await run().catch(e => e))).toEqual({
    problem: "simulation", hash: undefined,
    message: "The test run before sending failed, so nothing was sent. HostError: Error(Contract, #1)",
  });
  expect(sent).toHaveLength(0);
});

it("gives up with the hash when the transaction does not arrive", async () => {
  statuses = ["NOT_FOUND"];
  const error = problem(await run().catch(e => e));
  expect(error).toMatchObject({ problem: "timeout", hash: Buffer.from(sent[0].hash()).toString("hex") });
  expect(sent).toHaveLength(1);
});

it("gives up when RPC stops answering, and survives one lost answer", async () => {
  server.sendTransaction.mockImplementationOnce(async tx => { sent.push(tx); throw new Error("socket closed"); });
  server.getTransaction.mockRejectedValueOnce(new Error("socket closed"));
  expect((await run()).ledger).toBe(42);
  server.getTransaction.mockRejectedValue(new Error("socket closed"));
  expect(problem(await run().catch(e => e)).problem).toBe("timeout");
});

it("simulates again once when the chain changed after the simulation", async () => {
  statuses = ["FAILED", "SUCCESS"];
  await run();
  expect(server.simulateTransaction).toHaveBeenCalledTimes(2);
  statuses = ["FAILED"];
  expect(problem(await run().catch(e => e))).toMatchObject({ problem: "failed", hash: expect.any(String) });
  expect(sent).toHaveLength(4);
});

it("retries a busy node and reports a refusal", async () => {
  server.sendTransaction.mockResolvedValueOnce({ status: "TRY_AGAIN_LATER" } as rpc.Api.SendTransactionResponse);
  await run();
  expect(server.sendTransaction).toHaveBeenCalledTimes(2);
  server.sendTransaction.mockResolvedValue({ status: "ERROR" } as rpc.Api.SendTransactionResponse);
  expect(problem(await run().catch(e => e)).problem).toBe("rejected");
});

it("reports a dead node as a network problem", async () => {
  server.simulateTransaction.mockRejectedValue({ code: -32600, message: "node is down" });
  expect(problem(await run().catch(e => e))).toMatchObject({ problem: "network", message: expect.stringContaining("node is down") });
});
