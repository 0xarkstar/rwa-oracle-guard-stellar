import { Account, Keypair, rpc, SorobanDataBuilder, StrKey, xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Transaction } from "../src/attack/record.js";
import { client } from "../src/blend/chain.js";
import { answered, failures, feedsText } from "../src/blend/navResult.js";
import { server } from "../src/deploy/rpc.js";

const key = Keypair.random();
const pool = StrKey.encodeContract(Buffer.alloc(32, 1));
const template = new SorobanDataBuilder().build();
const trapped = xdr.TransactionResult.fromXdr(new xdr.TransactionResult({
  feeCharged: 100n, ext: xdr.TransactionResultExt.v0(), result: xdr.TransactionResultResult.txFailed([
    xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped())),
  ]),
}).toXdr());

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(server, "getAccount").mockImplementation(async id => new Account(id, "1"));
  vi.spyOn(server, "pollTransaction").mockResolvedValue(
    { status: "FAILED", ledger: 7, resultXdr: trapped } as unknown as rpc.Api.GetTransactionResponse);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function refusedLoan(...statuses: string[]) {
  const send = vi.spyOn(server, "sendTransaction");
  for (const status of statuses) send.mockResolvedValueOnce({ status, hash: "aa" } as rpc.Api.SendTransactionResponse);
  const transactions: Transaction[] = [];
  const sent = client(transactions).sendRefused("attacker requests loan withNav", key, pool, "submit", [], template);
  return { send, sent, transactions };
}

it("sends the refused loan again, the same transaction, while the network is busy", async () => {
  const { send, sent, transactions } = refusedLoan(...Array(4).fill("TRY_AGAIN_LATER"), "PENDING");
  const result = expect(sent).resolves.toMatchObject({ ledger: 7, operation: "invokeHostFunctionTrapped" });
  await vi.runAllTimersAsync();
  await result;
  expect(send).toHaveBeenCalledTimes(5);
  expect(new Set(send.mock.calls.map(([tx]) => tx)).size).toBe(1);
  expect(transactions).toHaveLength(1);
});

it("gives the refused loan up after five attempts", async () => {
  const { send, sent } = refusedLoan(...Array(6).fill("TRY_AGAIN_LATER"));
  const result = expect(sent).rejects.toThrow("RPC submission TRY_AGAIN_LATER after 5 attempts");
  await vi.runAllTimersAsync();
  await result;
  expect(send).toHaveBeenCalledTimes(5);
});

it("takes the honest loan only after every attack loan has an answer", () => {
  const loan = (status: "Borrowed" | "Refused" | "Unknown") => ({ status, transaction: "aa" });
  const all = { oneFeed: loan("Borrowed"), severalFeeds: loan("Borrowed"), withNav: loan("Refused") };
  expect(answered(all)).toBe(true);
  expect(answered({ ...all, withNav: loan("Unknown") })).toBe(false);
  expect(answered({ oneFeed: loan("Unknown") })).toBe(false);
});

it("tells a repeated step from one that failed for good", () => {
  const tx = (step: string, successful: boolean) => ({ step, successful });
  expect(failures([
    tx("attacker requests loan withNav", false), tx("cleanup sdexFeed set_sep", false), tx("cleanup sdexFeed set_sep", true),
  ])).toEqual({ failed: ["attacker requests loan withNav"], repeated: ["cleanup sdexFeed set_sep"] });
  // An earlier success does not cover a later failure.
  expect(failures([tx("honest borrow withNav", true), tx("honest borrow withNav", false)]).failed).toEqual(["honest borrow withNav"]);
});

it("names each step that writes a price to a feed", () => {
  for (const step of ["reporter", "setup", "cleanup"]) expect(feedsText).not.toContain(`"${step}"`);
  for (const step of ["reporter sdexFeed", "reporter secondaryFeed", "cleanup sdexFeed set_sep"]) expect(feedsText).toContain(`"${step}"`);
});
