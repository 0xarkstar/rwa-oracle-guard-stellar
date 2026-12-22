import { Account, Address, SorobanDataBuilder, type rpc, type Transaction, xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deployment } from "../src/data/deployment";
import { attackPrice, AttackError, attackUrl, checkAttack, loanFactor, parsePrice } from "../src/data/playground";
import recorded from "../../runs/blend-nav-1797946403995.json";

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

const noHash = "0".repeat(64);
type Status = "SUCCESS" | "FAILED" | "NOT_FOUND";
let friendbot: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>;
let statuses: Status[];
let sent: Transaction[];
let ledgerTime: number;

function fakeServer() {
  return {
    getAccount: vi.fn(async (id: string) => new Account(id, "7")),
    simulateTransaction: vi.fn(async () => ({
      _parsed: true, id: "1", latestLedger: 1, events: [], minResourceFee: "1000",
      transactionData: new SorobanDataBuilder().setResources(1000, 0, 100).setResourceFee(1000n),
      result: { auth: [], retval: outcome },
    }) as rpc.Api.SimulateTransactionResponse),
    sendTransaction: vi.fn(async (tx: Transaction) => {
      sent.push(tx);
      return { status: "PENDING" } as rpc.Api.SendTransactionResponse;
    }),
    getTransaction: vi.fn(async (hash: string) => {
      // The page reads the ledger time from the answer about a transaction that cannot exist.
      if (hash === noHash) return { status: "NOT_FOUND", txHash: hash, latestLedger: 41, latestLedgerCloseTime: ledgerTime } as rpc.Api.GetTransactionResponse;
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
    singleFeed: { price: "10.00", wouldLend: "8.10" },
    guardWithoutNav: { price: "10.00", state: "Normal", reasons: [], wouldLend: "8.10" },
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

it("lends as much as the pools of the recorded run would", async () => {
  const { tUSTRY, CETES } = recorded.settings.reserves;
  expect([(await run()).collateralFactor, loanFactor]).toEqual([tUSTRY.c_factor / 1e7, CETES.l_factor / 1e7]);
});

it("uses another account each time", async () => {
  expect((await run()).account).not.toBe((await run()).account);
});

it.each([
  ["", /number above 0/], [".", /number above 0/], ["-1", /number above 0/], ["1e3", /number above 0/], ["abc", /number above 0/],
  ["0", /above 0 and up to 1000 USD/], ["0,0", /above 0 and up to 1000 USD/], ["1000.01", /above 0 and up to 1000 USD/], ["100000", /above 0 and up to 1000 USD/],
  ["0.000000000000001", /at most 14 decimals/],
  ["1,004", /Use a point/], ["1,000.50", /Use a point/], ["1.000,50", /Use a point/], ["1,2,3", /Use a point/],
])("refuses the price %j with a true reason before any request", async (price, reason) => {
  expect(problem(await run(price).catch(e => e))).toMatchObject({ problem: "price", message: expect.stringMatching(reason) });
  expect(friendbot).not.toHaveBeenCalled();
});

it("reads prices exactly", () => {
  expect(["0,5", ",5", ".5", "0,500", "00.5"].map(parsePrice)).toEqual(Array(5).fill(usd(50)));
  expect([parsePrice("10."), parsePrice("10,"), parsePrice("1,0040")]).toEqual([usd(1000), usd(1000), 1_004n * 10n ** 11n]);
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

it("needs the account only once, because the next node may not know it yet", async () => {
  const { getAccount } = fakeServer();
  server.getAccount.mockRejectedValue(new Error("Account not found: G")).mockImplementationOnce(getAccount);
  statuses = ["FAILED", "SUCCESS"];
  expect((await run()).ledger).toBe(42);
  expect(sent.map(tx => tx.sequence)).toEqual(["8", "9"]);
});

it("survives one lost answer before sending", async () => {
  server.simulateTransaction.mockRejectedValueOnce(new Error("socket closed"));
  await run();
  expect(sent).toHaveLength(1);
});

it.each(["txNoAccount", "txBadSeq"])("sends the same transaction again to a node that is behind (%s)", async type => {
  server.sendTransaction.mockResolvedValueOnce({ status: "ERROR", errorResult: { result: { type } } } as rpc.Api.SendTransactionResponse);
  await run();
  const [[first], [second]] = server.sendTransaction.mock.calls;
  expect(server.sendTransaction).toHaveBeenCalledTimes(2);
  expect(second).toBe(first);
});

it.each([
  ["takes connections and never answers", () => {
    const never = () => new Promise<never>(() => {});
    server.getAccount.mockImplementation(never);
    server.getTransaction.mockImplementation(never);
  }, /Testnet does not answer\. Nothing was sent/],
  ["never shows the account", () => { server.getAccount.mockRejectedValue(new Error("Account not found: G")); }, /does not show the new account yet\. Nothing was sent/],
])("gives up funding after 30 s when testnet %s", async (_, breaks, message) => {
  breaks();
  const from = performance.now(), error = problem(await run().catch(e => e));
  expect(error).toMatchObject({ problem: "network", message: expect.stringMatching(message), hash: undefined });
  expect(performance.now() - from).toBeLessThan(31_000);
  expect(sent).toHaveLength(0);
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

it("asks again for the same transaction after a timeout and sends nothing", async () => {
  statuses = ["NOT_FOUND"];
  const { pending } = await run().catch(e => e) as AttackError;
  expect(pending).toEqual({ hash: Buffer.from(sent[0].hash()).toString("hex"), account: sent[0].source, until: now + 60 });
  const check = (latestLedgerCloseTime: number, status: Status = "NOT_FOUND") => {
    server.getTransaction.mockResolvedValueOnce({ status, ledger: 43, latestLedgerCloseTime, returnValue: outcome } as rpc.Api.GetTransactionResponse);
    return checkAttack(pending!, server);
  };
  expect(await check(now + 60).catch(e => e)).toMatchObject({ problem: "timeout", pending });
  expect(await check(now + 61).catch(e => e)).toMatchObject({ problem: "expired", pending: undefined });
  expect(await check(now + 61, "FAILED").catch(e => e)).toMatchObject({ problem: "failed", pending: undefined });
  expect(await check(now + 61, "SUCCESS")).toMatchObject({ hash: pending!.hash, account: pending!.account, ledger: 43, attackPrice: "10.00" });
  server.getTransaction.mockRejectedValueOnce(new Error("socket closed"));
  expect(await checkAttack(pending!, server).catch(e => e)).toMatchObject({ problem: "timeout", pending });
  expect(sent).toHaveLength(1);
});

it("gives up when RPC stops answering, and survives one lost answer", async () => {
  server.sendTransaction.mockImplementationOnce(async tx => { sent.push(tx); throw new Error("socket closed"); });
  const { getTransaction } = fakeServer();
  let lost = 1;
  server.getTransaction.mockImplementation(async hash => {
    if (hash !== noHash && lost-- > 0) throw new Error("socket closed");
    return getTransaction(hash);
  });
  expect((await run()).ledger).toBe(42);
  lost = Infinity;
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
  statuses = ["NOT_FOUND"];
  expect(problem(await run().catch(e => e)).problem).toBe("rejected");
});

it("shows the result of a transaction that testnet took although every reply refused it", async () => {
  server.sendTransaction.mockImplementation(async tx => {
    sent.push(tx);
    return { status: "ERROR", errorResult: { result: { type: "txBadSeq" } } } as rpc.Api.SendTransactionResponse;
  });
  statuses = ["SUCCESS"];
  expect(await run()).toMatchObject({ hash: Buffer.from(sent[0].hash()).toString("hex"), ledger: 42 });
  statuses = ["NOT_FOUND"];
  expect(problem(await run().catch(e => e))).toMatchObject({ problem: "rejected", message: expect.stringContaining("txBadSeq") });
});

it("reports a dead node as a network problem", async () => {
  server.simulateTransaction.mockRejectedValue({ code: -32600, message: "node is down" });
  expect(problem(await run().catch(e => e))).toMatchObject({ problem: "network", message: expect.stringMatching(/no usable answer\. Nothing was sent/) });
});
