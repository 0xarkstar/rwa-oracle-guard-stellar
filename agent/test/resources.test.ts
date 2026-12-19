import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  Account, Contract, Keypair, SorobanDataBuilder, StrKey, Transaction, xdr,
} from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { Client } from "../src/client.js";
import { Journal } from "../src/state.js";
import { address, i128 } from "../src/wire.js";

const guard = StrKey.encodeContract(Buffer.alloc(32));
const who = Keypair.fromPublicKey("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
const limit = { status: "FAILED", resultXdr: { result: { type: "txFailed", value: [
  { type: "opInner", value: { value: { type: "invokeHostFunctionResourceLimitExceeded" } } },
] } } };

function simulation(auth: xdr.SorobanAuthorizationEntry[] = []) {
  return { _parsed: true, transactionData: new SorobanDataBuilder().setResources(101, 0, 1560).setResourceFee(100n),
    result: { auth, retval: xdr.ScVal.scvVoid() } };
}

function fixture() {
  vi.spyOn(Transaction.prototype, "sign").mockImplementation(() => {});
  const server = {
    getAccount: vi.fn().mockResolvedValueOnce(new Account(who.publicKey(), "41"))
      .mockResolvedValueOnce(new Account(who.publicKey(), "42")),
    simulateTransaction: vi.fn(async () => simulation()),
    sendTransaction: vi.fn(async (_tx: Transaction) => ({ status: "PENDING" })),
    getTransaction: vi.fn().mockResolvedValue(limit),
  };
  const client = new Client(server as unknown as Client["server"], { guard, challenge: guard } as Client["ids"],
    { agent: who, attester: who, marketMaker: who });
  return { client, server };
}

afterEach(() => vi.restoreAllMocks());

it("stops after one fresh keeper retry and reports its hash", async () => {
  const { client, server } = fixture();
  const failed = await client.refresh(["Other", "XLM"]).catch(error => error);
  const sent = server.sendTransaction.mock.calls.map(([tx]) => tx);
  expect(server.simulateTransaction).toHaveBeenCalledTimes(2);
  expect(sent.map(tx => tx.sequence)).toEqual(["42", "43"]);
  expect(sent.map(tx => {
    const env = tx.toEnvelope();
    if (env.type !== "envelopeTypeTx" || env.value.tx.ext.type !== "sorobanData") throw Error();
    return env.value.tx.ext.value.resources;
  })).toMatchObject([
    { instructions: 122, diskReadBytes: 0, writeBytes: 1872 },
    { instructions: 152, diskReadBytes: 0, writeBytes: 2340 },
  ]);
  expect(failed).toMatchObject({ result: "failed", hash: Buffer.from(sent[1].hash()).toString("hex") });
});

it("does not rebuild an unconfirmed send", async () => {
  const { client, server } = fixture();
  server.sendTransaction.mockRejectedValueOnce(new Error("connection lost"));
  await expect(client.refresh(["Other", "XLM"])).rejects.toMatchObject({ result: "unconfirmed" });
  expect(server.simulateTransaction).toHaveBeenCalledOnce();
});

it("releases a failed commitment before reserving the retry hash", async () => {
  const { client, server } = fixture();
  const transfer = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: new Contract(guard).address().toScAddress(), functionName: "transfer",
      args: [address(who.publicKey()), address(guard), i128(100n)],
    })), subInvocations: [],
  });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: transfer.function, subInvocations: [transfer] }),
  });
  server.simulateTransaction.mockImplementation(async () => simulation([auth]));
  server.getTransaction.mockResolvedValueOnce(limit).mockResolvedValueOnce({ status: "SUCCESS", createdAt: 1 });
  const root = pathToFileURL(mkdtempSync(tmpdir() + "/retry-") + "/");
  try {
    const journal = new Journal(root);
    const receipt = await client.commit(["Other", "XLM"], Buffer.alloc(32), 100n, tx =>
      journal.reserve({ tx, digest: "digest", hash: "fixture", salt: "fake", kind: "ThinMarket" }));
    expect(new Journal(root).pending.get("digest")?.tx).toBe(receipt.hash);
    expect(server.sendTransaction).toHaveBeenCalledTimes(2);
  } finally {
    rmSync(root, { recursive: true });
  }
});
