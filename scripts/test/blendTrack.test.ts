import { Account, Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { beforeEach, expect, it, vi } from "vitest";

const submit = vi.hoisted(() => vi.fn());
vi.mock("../src/submit.js", () => ({
  submit, prepareWrite: async (_: unknown, tx: unknown) => tx,
  withResourceRetry: (attempt: (retry: boolean) => unknown) => attempt(false),
}));
import { client } from "../src/blend/chain.js";
import { server } from "../src/deploy/rpc.js";
import type { Transaction } from "../src/attack/record.js";

const key = Keypair.random();
const op = Operation.createStellarAssetContract({ asset: new Asset("tBLND", key.publicKey()) });
const pay = Operation.payment({ destination: key.publicKey(), asset: Asset.native(), amount: "1" });

beforeEach(() => {
  vi.spyOn(server, "getAccount").mockImplementation(async id => new Account(id, "1"));
  submit.mockReset();
});

// The file is what a rerun finds after the process stopped.
function setup() {
  const transactions: Transaction[] = [];
  const file: { steps: string[] } = { steps: [] };
  return { file, c: client(transactions, () => {}, () => { file.steps = transactions.map(t => t.step); }) };
}

it.each(["send", "classic"] as const)("has saved the hash when %s loses the reply", async kind => {
  const { file, c } = setup();
  submit.mockImplementation(async () => {
    expect(file.steps).toEqual(["lender deposit"]);
    throw new Error("RPC reply lost");
  });
  await expect(kind === "send" ? c.send("lender deposit", key, op) : c.classic("lender deposit", key, [pay]))
    .rejects.toThrow("RPC reply lost");
  expect(submit).toHaveBeenCalledTimes(1);
  expect(file.steps).toEqual(["lender deposit"]);
});

it.each(["send", "classic"] as const)("drops the hash when RPC rejects the transaction from %s", async kind => {
  const { file, c } = setup();
  submit.mockImplementation(async (_server, _tx, _step, failed?: () => void) => {
    failed?.();
    throw new Error("RPC submission ERROR");
  });
  await expect(kind === "send" ? c.send("lender deposit", key, op) : c.classic("lender deposit", key, [pay]))
    .rejects.toThrow("RPC submission ERROR");
  expect(file.steps).toEqual([]);
});
