import { Address, Contract, Keypair, Operation, rpc, xdr } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { bookStats } from "../src/market.js";
import {
  cetesNav, challengeConfig, decimal, deploymentAction, marketSeed, marketSpecs, scale,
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
