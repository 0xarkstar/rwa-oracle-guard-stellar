import { Account, Address, Contract, Keypair, Operation, rpc, SorobanDataBuilder, Transaction, xdr } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { bookStats } from "../src/market.js";
import {
  cetesNav, challengeConfig, decimal, deploymentAction, marketSeed, marketSpecs, marketTimes, optionSpecs, perpSpecs, scale,
  type Deployment,
} from "../src/deploy/plan.js";
import { codeHash, server, writer } from "../src/deploy/rpc.js";
import book from "./fixtures/book.json" with { type: "json" };

const id = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
const ids = { guard: id(1), challenge: id(2), predictionMarket: id(3), sdexFeed: id(4), secondaryFeed: id(5) };
afterEach(() => vi.restoreAllMocks());

it("reads the live Wasm digest from a contract instance ledger entry", async () => {
  const key = new Contract(ids.guard).getFootprint();
  if (key.type !== "contractData") throw new Error("Expected a contract footprint");
  const wasmHash = Buffer.alloc(32, 0xaa);
  const val = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ...key.value, ext: xdr.ExtensionPoint.v0(),
    val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(wasmHash), storage: null,
    })),
  }));
  vi.spyOn(server, "getLedgerEntries")
    .mockResolvedValueOnce({ entries: [{ key, val }], latestLedger: 1 })
    .mockResolvedValueOnce({ entries: [], latestLedger: 2 });
  await expect(codeHash(ids.guard)).resolves.toEqual(wasmHash.toString("hex"));
  await expect(codeHash(ids.guard)).resolves.toBeUndefined();
});

it("reuses matching on-chain hashes and requires force for changed or missing instances", () => {
  expect(deploymentAction(false, undefined, undefined, "aa")).toBe("deploy");
  expect(deploymentAction(false, ids.guard, "aa", "aa")).toBe("reuse");
  expect(() => deploymentAction(false, ids.guard, "bb", "aa")).toThrow("--force");
  expect(() => deploymentAction(false, ids.guard, undefined, "aa")).toThrow("--force");
  expect(deploymentAction(true, ids.guard, "bb", "aa")).toBe("deploy");
});

it("sizes bonds in seven-decimal tUSDC and doubles the bond per escalation", () => {
  const admin = Keypair.random().publicKey();
  expect(challengeConfig(ids.guard, id(6), admin)).toEqual({
    guard: ids.guard, bond_token: id(6), arbiter: admin, base_bond: 100000000n, reward: 50000000n,
    escalation_bps: 10000, escalation_window_secs: 3600n, reveal_min_ledgers: 1, reveal_max_secs: 600n,
    dispute_window_secs: 300n, resolve_timeout_secs: 1800n, max_caution_secs: 1800n,
  });
});

it("scales the SDEX midpoint and snapshot without floating point rounding", () => {
  const sample = {
    ...bookStats(book), volume24hUsd: "2.0000001", trades24h: 2, uniqueTraders24h: 2, ts: 321,
  };
  expect(marketSeed(sample)).toEqual({
    mid: 2n * scale,
    snapshot: {
      ts: 321n, volume_24h_usd: 200000010000000n, trades_24h: 2, unique_traders_24h: 2,
      depth_usd: 1510000000000000n,
    },
  });
  expect(() => marketSeed({ ...sample, ...bookStats({ ...book, bids: [] }) })).toThrow("both sides");
});

it("converts RedStone USD to MXN NAV using Reflector decimals", () => {
  expect(decimal(cetesNav(125000000n, 5000000000000n, 14))).toBe("25.00000000000000");
  expect(cetesNav(125000000n, 5000000n, 8)).toBe(25n * scale);
  expect(() => cetesNav(125000000n, 0n, 14)).toThrow("Invalid");
});

it("keeps the market pair in the same settlement bucket with explicit fallback semantics", () => {
  const specs = (supported: boolean) => marketSpecs(ids, { tag: "Stellar", values: [id(6)] }, id(7),
    1800000000, supported);
  const { guard, naive } = specs(true);
  expect(guard).toMatchObject({
    oracle_kind: { tag: "Guard" }, oracle: ids.guard, condition: { tag: "NavDeviationAbove", values: [100] },
  });
  expect(naive).toMatchObject({
    oracle_kind: { tag: "Sep40Only" }, oracle: ids.sdexFeed,
    condition: { tag: "PriceAbove", values: [101000000000000n] },
  });
  expect(guard.expiry_ts).toEqual(naive.expiry_ts);
  expect(guard.close_ts).toBeLessThan(guard.expiry_ts - guard.expiry_ts % 300n);
  expect(guard.settle_window_secs).toBeGreaterThanOrEqual(300n);
  expect(guard.max_defer_secs).toBeLessThan(63n * 300n);
  expect(specs(false).guard.condition).toEqual(naive.condition);
  expect(specs(false).guard.question).toContain("1.01");
});

it("pairs tUSTRY perp and call specs with the guard and the raw SDEX feed", () => {
  const asset = { tag: "Stellar" as const, values: [id(6)] as [string] };
  const collateral = id(7);
  const perps = perpSpecs(ids, asset, collateral);
  const calls = optionSpecs(ids, asset, collateral, 1800000000);
  for (const specs of [perps, calls]) {
    expect(specs.guard).toMatchObject({ oracle: ids.guard, oracle_kind: { tag: "Guard" }, asset, collateral });
    expect(specs.naive).toEqual({ ...specs.guard, oracle: ids.sdexFeed, oracle_kind: { tag: "Sep40Only" } });
  }
  expect(perps.guard).toMatchObject({
    max_leverage_bps: 100000, maintenance_margin_bps: 900, liquidation_fee_bps: 50,
  });
  expect(calls.guard).toMatchObject({
    strike: 101000000000000n, expiry_ts: 1800000000n, capacity: 100n, cap: 1000000n,
    premium_per_unit: 10000n, settle_window_secs: 900n, max_defer_secs: 3600n,
  });
});

it("recovers the market ID from an interrupted confirmation without signing or resubmitting", async () => {
  const pending: NonNullable<Deployment["pending"]> = {
    contracts: ids, completed: [], transaction: { step: "create guard", hash: "fixture" },
  };
  const send = vi.spyOn(server, "sendTransaction").mockRejectedValue(new Error("unexpected send"));
  const poll = vi.spyOn(server, "pollTransaction")
    .mockResolvedValueOnce({ status: "NOT_FOUND" } as rpc.Api.GetTransactionResponse)
    .mockResolvedValueOnce({ status: "SUCCESS", returnValue: xdr.ScVal.scvU64(7n) } as rpc.Api.GetTransactionResponse);
  const op = Operation.manageData({ name: "test", value: "1" });
  const resume = () => writer(pending, vi.fn())(Keypair.random(), op, "create guard");
  await expect(resume()).rejects.toThrow("NOT_FOUND");
  expect(pending.transaction?.hash).toEqual("fixture");
  await expect(resume()).resolves.toBe(7n);
  expect(poll).toHaveBeenCalledWith("fixture", { attempts: 60 });
  expect(pending.transaction).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

it("aligns expiry to a future bucket and keeps betting open for short demos", () => {
  expect(marketTimes(300, 180)).toEqual({ expiryTs: 11100, closeTs: 10500 });
  expect(marketTimes(301, 5)).toEqual({ expiryTs: 900, closeTs: 750 });
  expect(marketTimes(240, 1)).toEqual({ expiryTs: 300, closeTs: 270 });
  for (const minutes of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    expect(() => marketTimes(300, minutes)).toThrow("--expiry-mins");
  }
});

it("retries a lost send only after ledger expiry with the transaction sequence still unused", async () => {
  const pending: NonNullable<Deployment["pending"]> = { contracts: ids, completed: [] };
  const key = Keypair.random();
  const save = vi.fn();
  const op = new Contract(ids.guard).call("create_market");
  const run = () => writer(pending, save)(key, op, "create guard");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(Transaction.prototype, "sign").mockImplementation(() => {});
  const account = vi.spyOn(server, "getAccount").mockImplementation(async id => new Account(id, "41"));
  vi.spyOn(server, "simulateTransaction").mockImplementation(async () => simulation());
  const send = vi.spyOn(server, "sendTransaction")
    .mockRejectedValueOnce(new Error("lost response"))
    .mockResolvedValueOnce({ hash: "retry", status: "PENDING", latestLedger: 1, latestLedgerCloseTime: 1 });
  await expect(run()).rejects.toThrow("lost response");
  expect(pending.transaction).toMatchObject({ step: "create guard", sequence: "42", hash: expect.any(String) });
  const maxTime = pending.transaction!.maxTime!;
  expect(maxTime).toBeGreaterThan(0);
  const missing = (time: number) =>
    ({ status: "NOT_FOUND", latestLedgerCloseTime: time } as rpc.Api.GetTransactionResponse);
  const poll = vi.spyOn(server, "pollTransaction")
    .mockResolvedValueOnce(missing(maxTime)).mockResolvedValueOnce(missing(maxTime + 1))
    .mockResolvedValueOnce(missing(maxTime + 2))
    .mockResolvedValueOnce({ status: "SUCCESS", returnValue: xdr.ScVal.scvU64(8n) } as rpc.Api.GetTransactionResponse);
  await expect(run()).rejects.toThrow("NOT_FOUND");
  account.mockResolvedValueOnce(new Account(key.publicKey(), "42"));
  await expect(run()).rejects.toThrow("consumed sequence");
  expect(send).toHaveBeenCalledTimes(1);
  expect(poll).toHaveBeenCalledWith(pending.transaction!.hash, { attempts: 60 });
  await expect(run()).resolves.toBe(8n);
  expect(send).toHaveBeenCalledTimes(2);
  expect(pending.transaction).toBeUndefined();
});

function simulation(bytes = 1536) {
  return {
    _parsed: true, id: "test", events: [], latestLedger: 1, minResourceFee: "21479",
    transactionData: new SorobanDataBuilder().setReadOnly([new Contract(ids.guard).getFootprint()])
      .setResources(6265646, 11, bytes).setResourceFee(21479n),
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  } satisfies rpc.Api.SimulateTransactionSuccessResponse;
}

const limit = {
  status: "FAILED",
  resultXdr: new xdr.TransactionResult({
    feeCharged: 0n, ext: xdr.TransactionResultExt.v0(),
    result: xdr.TransactionResultResult.txFailed([xdr.OperationResult.opInner(
      xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionResourceLimitExceeded()),
    )]),
  }),
} as rpc.Api.GetTransactionResponse;

it("re-simulates once with a fresh sequence, budget and checkpoint after a resource failure", async () => {
  const key = Keypair.random();
  const pending: NonNullable<Deployment["pending"]> = { contracts: ids, completed: [] };
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(Transaction.prototype, "sign").mockImplementation(() => {});
  vi.spyOn(server, "getAccount").mockResolvedValueOnce(new Account(key.publicKey(), "41"))
    .mockResolvedValueOnce(new Account(key.publicKey(), "42"));
  const simulate = vi.spyOn(server, "simulateTransaction").mockResolvedValueOnce(simulation())
    .mockResolvedValueOnce(simulation(1684));
  const send = vi.spyOn(server, "sendTransaction").mockImplementation(async tx => {
    const hash = Buffer.from(tx.hash()).toString("hex");
    expect(pending.transaction?.hash).toBe(hash);
    return { status: "PENDING", hash, latestLedger: 1, latestLedgerCloseTime: 1 };
  });
  vi.spyOn(server, "pollTransaction").mockResolvedValueOnce(limit)
    .mockResolvedValueOnce({ status: "SUCCESS", returnValue: xdr.ScVal.scvU64(7n) } as rpc.Api.GetTransactionResponse);
  const write = writer(pending, vi.fn());
  await expect(write(key, new Contract(ids.guard).call("refresh"), "refresh")).resolves.toBe(7n);
  expect(simulate).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.map(([tx]) => (tx as Transaction).sequence)).toEqual(["42", "43"]);
  const budgets = send.mock.calls.map(([tx]) => {
    const env = tx.toEnvelope();
    if (env.type !== "envelopeTypeTx" || env.value.tx.ext.type !== "sorobanData") throw Error();
    const data = env.value.tx.ext.value;
    expect(data.resources.footprint.readOnly).toEqual([new Contract(ids.guard).getFootprint()]);
    expect(BigInt(tx.fee)).toBe(200000n + data.resourceFee);
    expect(data.resourceFee).toBeGreaterThan(1026569n);
    return data.resources;
  });
  expect(budgets).toMatchObject([
    { instructions: 7518776, diskReadBytes: 14, writeBytes: 1844 },
    { instructions: 9398469, diskReadBytes: 17, writeBytes: 2526 },
  ]);
  expect(pending.transaction).toBeUndefined();
});

it("does not retry an interrupted resource retry a second time", async () => {
  const pending: NonNullable<Deployment["pending"]> = {
    contracts: ids, completed: [], transaction: { step: "refresh", hash: "retry", retry: true },
  };
  vi.spyOn(server, "pollTransaction").mockResolvedValue(limit);
  const account = vi.spyOn(server, "getAccount").mockRejectedValue(new Error("unexpected attempt"));
  const write = writer(pending, vi.fn());
  await expect(write(Keypair.random(), new Contract(ids.guard).call("refresh"), "refresh"))
    .rejects.toThrow("txFailed, invokeHostFunctionResourceLimitExceeded");
  expect(account).not.toHaveBeenCalled();
  expect(pending.transaction).toBeUndefined();
});
