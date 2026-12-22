import { Account, Keypair, Operation, rpc, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { padResources } from "../../shared/soroban.js";
import { txOptions } from "../src/setup.js";
import { submit } from "../src/submit.js";

const server = new rpc.Server("https://example.invalid");
const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), txOptions)
  .addOperation(Operation.manageData({ name: "test", value: "1" })).setTimeout(180).build();
const response = { hash: "test-hash", latestLedger: 1, latestLedgerCloseTime: 1 };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["PENDING", "DUPLICATE"] as const)("waits and retries the same transaction before polling %s", async status => {
  vi.useFakeTimers();
  const send = vi.spyOn(server, "sendTransaction")
    .mockResolvedValueOnce({ ...response, status: "TRY_AGAIN_LATER" })
    .mockResolvedValue({ ...response, status });
  const poll = vi.spyOn(server, "pollTransaction")
    .mockResolvedValue({ status: "SUCCESS" } as rpc.Api.GetTransactionResponse);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const done = submit(server, tx, "test");
  await vi.advanceTimersByTimeAsync(4999);
  expect(send).toHaveBeenCalledTimes(1);
  expect(poll).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  await done;
  expect(send.mock.calls).toEqual([[tx], [tx]]);
  expect(log).toHaveBeenCalledWith("test", "transaction", response.hash);
  expect(poll).toHaveBeenCalledWith(response.hash, { attempts: 60 });
});

it("stops on persistent backpressure without polling", async () => {
  vi.useFakeTimers();
  const send = vi.spyOn(server, "sendTransaction").mockResolvedValue({ ...response, status: "TRY_AGAIN_LATER" });
  const poll = vi.spyOn(server, "pollTransaction").mockRejectedValue(new Error("unexpected poll"));
  const failed = expect(submit(server, tx, "test")).rejects.toThrow("TRY_AGAIN_LATER after 5 attempts");
  await vi.runAllTimersAsync();
  await failed;
  expect(send).toHaveBeenCalledTimes(5);
  expect(poll).not.toHaveBeenCalled();
});

it("propagates submission and confirmation errors without resubmitting", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const send = vi.spyOn(server, "sendTransaction")
    .mockResolvedValueOnce({ ...response, status: "ERROR" })
    .mockResolvedValue({ ...response, status: "PENDING" });
  const poll = vi.spyOn(server, "pollTransaction")
    .mockResolvedValue({ status: "NOT_FOUND" } as rpc.Api.GetTransactionResponse);
  await expect(submit(server, tx, "test")).rejects.toThrow("RPC submission ERROR");
  expect(poll).not.toHaveBeenCalled();
  await expect(submit(server, tx, "test")).rejects.toThrow("RPC confirmation NOT_FOUND");
  expect(send).toHaveBeenCalledTimes(2);
});

it("preserves RPC transaction and operation codes on rejection and ledger failure", async () => {
  const result = (result: xdr.TransactionResultResult) => new xdr.TransactionResult({
    feeCharged: 0n, ext: xdr.TransactionResultExt.v0(), result,
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(server, "sendTransaction")
    .mockResolvedValueOnce({ ...response, status: "ERROR", errorResult: result(xdr.TransactionResultResult.txBadSeq()) })
    .mockResolvedValueOnce({ ...response, status: "PENDING" });
  const inner = xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded());
  vi.spyOn(server, "pollTransaction").mockResolvedValue({
    status: "FAILED", resultXdr: result(xdr.TransactionResultResult.txFailed([xdr.OperationResult.opInner(inner)])),
  } as rpc.Api.GetTransactionResponse);
  const failed = vi.fn();
  await expect(submit(server, tx, "test", failed)).rejects.toThrow("txBadSeq");
  await expect(submit(server, tx, "test", failed)).rejects.toThrow("txFailed, paymentUnderfunded");
  expect(failed).toHaveBeenCalledTimes(2);
});

it("rounds the resource fee up and caps padded resources at testnet limits", () => {
  const data = new SorobanDataBuilder().setResources(390_000_000, 180_000, 120_000).setResourceFee(21479n);
  padResources(data, false);
  expect(data.build()).toMatchObject({
    resources: { instructions: 400_000_000, diskReadBytes: 200_000, writeBytes: 132_096 },
    resourceFee: 1_225_775n,
  });
});

it("keeps a large rent payment within the 32-bit transaction fee", () => {
  const data = new SorobanDataBuilder().setResources(1, 0, 100).setResourceFee(3_900_000_000n);
  padResources(data, false);
  const { resourceFee } = data.build();
  expect(resourceFee).toBe(4_293_967_295n);
  expect(resourceFee + BigInt(txOptions.fee)).toBeLessThan(2n ** 32n);
});
