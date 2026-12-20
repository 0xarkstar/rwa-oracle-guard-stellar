import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Account, Address, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { wrapFetchWithPayment, type PaymentRequirements } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { afterEach, expect, it, vi } from "vitest";
import { app } from "../src/app.js";
import { agentClient } from "../src/client.js";
import { network } from "../src/config.js";
import { GuardSimulationError, type Report } from "../src/guard.js";
import { payments } from "../src/payments.js";

const ids = {
  guard: "guard", distributor: Keypair.random().publicKey(),
  tUSTRY: "CDPO7ZDNH7U72EMQSIHI3VK2UJB2PID4QIWZ3S7K73UWFX6J2GASTHIO",
  tUSDC: "CDYMKDURGTK6SGLM7PLBFI3B67QS7DYZHCBVGYAFTCWU6CHOZH4EMUON",
};
const report: Report = {
  state: ["Normal"], reasons: 0, price: 2n * 10n ** 14n, timestamp: 1200n,
  nav_usd: 2n * 10n ** 14n, median: null, sources_fresh: 2, sources_total: 2,
};
const url = "http://local/v1/signal/tUSTRY";
const receipt = { success: true, network, transaction: "a".repeat(64) } as const;

const payer = Keypair.random().publicKey();
let nonce = 0n;
function transfer(offer: PaymentRequirements, id = ++nonce, from = payer) {
  const address = new Address(from);
  const call = new xdr.InvokeContractArgs({
    contractAddress: new Address(offer.asset).toScAddress(), functionName: "transfer",
    args: [address.toScVal(), new Address(offer.payTo).toScVal(), nativeToScVal(BigInt(offer.amount), { type: "i128" })],
  });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: address.toScAddress(), nonce: id, signatureExpirationLedger: 12345,
      signature: xdr.ScVal.scvBytes(new Uint8Array(64)),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [],
    }),
  });
  return { func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [auth] };
}

let sequence = 0;
function transaction(operation: ReturnType<typeof transfer>) {
  return new TransactionBuilder(new Account(ids.distributor, String(++sequence)), {
    fee: "100", networkPassphrase: Networks.TESTNET,
  }).addOperation(Operation.invokeHostFunction(operation)).setTimeout(60).build().toXdr();
}

async function fixture(evidenceDir?: URL) {
  const oracle = {
    supports: (name: string) => name === "tUSTRY" || name === "XLM",
    status: vi.fn(async (): Promise<Report> => report),
    evaluate: vi.fn(async (): Promise<Report> => report),
    history: vi.fn(async () => [{ timestamp: 1200, state: "NORMAL" }]),
  };
  const server = await payments(Keypair.random().secret());
  const verify = vi.spyOn(server, "verifyPayment").mockResolvedValue({ isValid: true });
  const settle = vi.spyOn(server, "settlePayment").mockResolvedValue(receipt);
  const api = app(ids, oracle, server, { signal: 100000n, evidence: 500000n }, evidenceDir);

  // Exercise Express and the SDK headers in memory without a listener or an RPC.
  const request: typeof fetch = async (input, init) => {
    const source = new Request(input, init);
    const target = new URL(source.url);
    const req = new IncomingMessage(new Socket());
    req.method = source.method;
    req.url = target.pathname;
    req.headers = { host: target.host, ...Object.fromEntries(source.headers) };
    const res = new ServerResponse(req);
    return new Promise<Response>(resolve => {
      res.end = ((body: string | Buffer) => {
        resolve(new Response(body.toString(), { status: res.statusCode, headers: res.getHeaders() as Record<string, string> }));
        return res;
      }) as typeof res.end;
      api(req, res);
    });
  };
  const scheme = new ExactStellarScheme(createEd25519Signer(Keypair.random().secret(), network));
  vi.spyOn(scheme, "createPaymentPayload").mockImplementation(async (_, offer) => ({
    x402Version: 2, payload: { transaction: transaction(transfer(offer)) },
  }));
  const agent = agentClient(ids, scheme);
  return { request, pay: wrapFetchWithPayment(request, agent.client), agent, oracle, server, verify, settle };
}

function retry(accepted: PaymentRequirements, xdr = transaction(transfer(accepted))) {
  return { headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader({
    x402Version: 2, accepted, payload: { transaction: xdr },
  }) } };
}

afterEach(() => vi.restoreAllMocks());

it("serves health without the oracle and rejects unknown assets and invalid evidence names", async () => {
  const { request, oracle } = await fixture();
  expect(await (await request("http://local/v1/health")).json()).toEqual({ ok: true });
  expect((await request(url + "unknown")).status).toBe(404);
  expect((await request("http://local/v1/evidence/..%2Ftestnet")).status).toBe(404);
  expect(oracle.status).not.toHaveBeenCalled();
  expect(oracle.evaluate).not.toHaveBeenCalled();
});

it("advertises both sponsored testnet transfers in a v2 challenge", async () => {
  const { request, verify } = await fixture();
  const res = await request(url);
  expect(res.status).toBe(402);
  const challenge = decodePaymentRequiredHeader(res.headers.get("payment-required")!);
  expect(challenge).toEqual(await res.json());
  const common = { scheme: "exact", network, payTo: ids.distributor, maxTimeoutSeconds: 60,
    extra: { areFeesSponsored: true } };
  expect(challenge).toMatchObject({ x402Version: 2, resource: { url }, accepts: [
    { ...common, asset: ids.tUSDC, amount: "100000" },
    { ...common, asset: ids.tUSTRY, amount: "50000" },
  ] });
  expect(verify).not.toHaveBeenCalled();
});

it.each(["Normal", "Caution", "Halt"] as const)("pays the preferred allowed asset for %s", async state => {
  const { pay, agent, oracle, settle } = await fixture();
  oracle.status.mockResolvedValue({ ...report, state: [state], reasons: state === "Normal" ? 0 : 4096 });
  const res = await pay(url);
  expect(res.status).toBe(200);
  expect(agent.selected()).toBe(state === "Normal" ? "tUSTRY" : "tUSDC");
  expect(decodePaymentResponseHeader(res.headers.get("payment-response")!)).toEqual(receipt);
  expect(settle).toHaveBeenCalledOnce();
  expect(await res.json()).toEqual({
    asset: "tUSTRY", state: state.toUpperCase(), reasons: state === "Normal" ? [] : ["CHALLENGED"],
    timestamp: 1200, price: "200000000000000", nav_usd: "200000000000000", median: null,
    decimals: 14, sources_fresh: 2, sources_total: 2, rounds: [{ timestamp: 1200, state: "NORMAL" }],
  });
});

it.each(["Caution", "Halt"] as const)("withdraws the old quote immediately on %s", async state => {
  const { request, oracle, verify } = await fixture();
  const initial = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  oracle.status.mockResolvedValue({ ...report, state: [state] });
  const res = await request(url, retry(initial.accepts[1]));
  expect(res.status).toBe(402);
  expect(await res.json()).toMatchObject({ accepts: [initial.accepts[0]] });
  expect(verify).not.toHaveBeenCalled();
});

it.each(["Caution", "Halt"] as const)("refuses the quoted tUSTRY on live %s despite stored NORMAL", async state => {
  const { request, oracle, verify, settle } = await fixture();
  const { accepts } = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  oracle.evaluate.mockResolvedValue({
    ...report, state: [state], reasons: state === "Halt" ? 2 | 16384 : 1, sources_fresh: 0, timestamp: 2100n,
  });
  for (const init of [undefined, retry(accepts[1])]) {
    const res = await request(url, init);
    expect(res.status).toBe(402);
    expect(decodePaymentRequiredHeader(res.headers.get("payment-required")!).accepts).toEqual([accepts[0]]);
  }
  expect(verify).not.toHaveBeenCalled();
  expect(settle).not.toHaveBeenCalled();
});

it("prices the tUSTRY option from the live evaluation", async () => {
  const { request, oracle } = await fixture();
  oracle.evaluate.mockResolvedValue({ ...report, price: 100025000000000n });
  const { accepts } = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  expect(accepts[1]).toMatchObject({ asset: ids.tUSTRY, amount: "99976" });
  expect(oracle.evaluate).toHaveBeenCalledWith("tUSTRY");
});

it.each(["status", "evaluate"] as const)("offers and accepts only tUSDC when %s fails", async method => {
  const { request, oracle, verify, settle } = await fixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { accepts } = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  const failure = method === "status" ? new GuardSimulationError("private fixture data") : new Error("private fixture data");
  oracle[method].mockRejectedValue(failure);
  const challenge = await request(url);
  expect(challenge.status).toBe(402);
  expect(await challenge.json()).toMatchObject({ accepts: [accepts[0]] });
  expect((await request(url, retry(accepts[1]))).status).toBe(402);
  expect((await request(url, retry(accepts[0]))).status).toBe(200);
  expect(verify).toHaveBeenCalledOnce();
  expect(settle).toHaveBeenCalledOnce();
  const cause = method === "status" ? "simulation failed" : "RPC read failed";
  expect(log).toHaveBeenCalledWith(`Guard ${method}(tUSTRY) ${cause}`);
  expect(JSON.stringify(log.mock.calls)).not.toContain("private fixture data");
});

it("does not settle when neither report can supply the purchased signal", async () => {
  const { pay, agent, oracle, settle } = await fixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  oracle.status.mockRejectedValue(new Error("RPC failed"));
  oracle.evaluate.mockRejectedValue(new Error("RPC failed"));
  expect((await pay(url)).status).toBe(503);
  expect(log).toHaveBeenCalledWith("GET /v1/signal/:asset asset=tUSTRY Guard report unavailable");
  expect(agent.selected()).toBe("tUSDC");
  expect(settle).not.toHaveBeenCalled();
});

it("logs a failed signal read safely and accepts the same payment on retry", async () => {
  const { request, oracle, settle } = await fixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const path = "http://local/v1/signal/XLM";
  const { accepts } = decodePaymentRequiredHeader((await request(path)).headers.get("payment-required")!);
  const fakeSeed = "S" + "A".repeat(55);
  oracle.status.mockResolvedValueOnce(report).mockRejectedValueOnce(new Error(`RPC: timed out ${fakeSeed} token=fixture`));
  const payment = retry(accepts[0]);
  const res = await request(path, payment);
  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({ error: "Signal or payment service unavailable" });
  expect(log).toHaveBeenCalledWith(expect.stringContaining("GET /v1/signal/:asset asset=XLM RPC: timed out"));
  expect(JSON.stringify(log.mock.calls)).not.toContain(fakeSeed);
  expect(JSON.stringify(log.mock.calls)).not.toContain("fixture");
  expect(settle).not.toHaveBeenCalled();
  expect((await request(path, payment)).status).toBe(200);
  expect(settle).toHaveBeenCalledOnce();
});

it("accepts a valid payment after verification failed for the same asset, payer and nonce", async () => {
  const { request, verify, settle } = await fixture();
  const { accepts } = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  const operation = transfer(accepts[0]);
  verify.mockResolvedValueOnce({ isValid: false });
  expect((await request(url, retry(accepts[0], transaction(operation)))).status).toBe(402);
  expect(settle).not.toHaveBeenCalled();
  expect((await request(url, retry(accepts[0], transaction(operation)))).status).toBe(200);
  expect(verify).toHaveBeenCalledTimes(2);
  expect(settle).toHaveBeenCalledOnce();
});

it("rejects a settled transfer rewrapped with a new sequence before verification", async () => {
  const { request, verify, settle } = await fixture();
  const { accepts } = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  const operation = transfer(accepts[0]);
  const first = transaction(operation);
  const second = transaction(operation);
  expect(second).not.toBe(first);
  expect((await request(url, retry(accepts[0], first))).status).toBe(200);
  expect((await request(url, retry(accepts[0], second))).status).toBe(402);
  const extra = transfer(accepts[1]);
  const reordered = transaction({ ...operation, auth: [...extra.auth, ...operation.auth] });
  expect((await request(url, retry(accepts[0], reordered))).status).toBe(402);
  expect(verify).toHaveBeenCalledOnce();
  expect(settle).toHaveBeenCalledOnce();
});

it("distinguishes payer, asset and full-width nonce", async () => {
  const { request } = await fixture();
  const { accepts } = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  const id = 2n ** 53n;
  for (const [offer, operation] of [
    [accepts[0], transfer(accepts[0], id)],
    [accepts[0], transfer(accepts[0], id + 1n)],
    [accepts[0], transfer(accepts[0], id, Keypair.random().publicKey())],
    [accepts[1], transfer(accepts[1], id)],
  ] as const) {
    expect((await request(url, retry(offer, transaction(operation)))).status).toBe(200);
  }
});

it("rejects concurrent and settled replays before verification through the payment timeout", async () => {
  const { request, verify, settle } = await fixture();
  const { accepts } = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  const xdr = transaction(transfer(accepts[0]));
  const payment = retry(accepts[0], xdr);
  vi.useFakeTimers();
  try {
    const responses = await Promise.all([request(url, payment), request(url, payment)]);
    expect(responses.map(res => res.status).sort()).toEqual([200, 402]);
    vi.advanceTimersByTime(accepts[0].maxTimeoutSeconds * 1000 - 1);
    expect((await request(url, retry(accepts[0], xdr + "\n"))).status).toBe(402);
    expect(verify).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect((await request(url, retry(accepts[0], xdr + "\n"))).status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});

it("rejects malformed or underpriced payments and withholds the signal on verify or settle failure", async () => {
  const { request, verify, settle, oracle } = await fixture();
  const { accepts } = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  expect((await request(url, { headers: { "payment-signature": "bad" } })).status).toBe(402);
  expect((await request(url, retry(accepts[0], "bad"))).status).toBe(402);
  const noAuth = { ...transfer(accepts[0]), auth: [] };
  expect((await request(url, retry(accepts[0], transaction(noAuth)))).status).toBe(402);
  expect((await request(url, retry({ ...accepts[0], amount: "1" }))).status).toBe(402);
  expect(verify).not.toHaveBeenCalled();
  verify.mockResolvedValueOnce({ isValid: false });
  expect((await request(url, retry(accepts[0]))).status).toBe(402);
  expect(oracle.history).not.toHaveBeenCalled();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  oracle.history.mockRejectedValueOnce(new Error("RPC failed"));
  expect((await request(url, retry(accepts[0]))).status).toBe(503);
  expect(log).toHaveBeenCalledWith("GET /v1/signal/:asset asset=tUSTRY RPC failed");
  expect(settle).not.toHaveBeenCalled();
  settle.mockResolvedValueOnce({ ...receipt, success: false });
  const failed = await request(url, retry(accepts[0]));
  expect(failed.status).toBe(402);
  expect(await failed.json()).not.toHaveProperty("rounds");
});

it("serves existing watcher evidence at the higher price and skips settlement for missing files", async () => {
  const dir = mkdtempSync(tmpdir() + "/x402-");
  try {
    const { request, pay, settle, oracle, agent } = await fixture(pathToFileURL(dir + "/"));
    const hash = "d".repeat(64);
    const path = "http://local/v1/evidence/" + hash;
    expect((await request(path)).status).toBe(404);
    expect(settle).not.toHaveBeenCalled();
    const evidence = { evidence: { kind: "ThinMarket" }, explanation: "test" };
    writeFileSync(dir + "/" + hash + ".json", JSON.stringify(evidence));
    expect(await (await request(path)).json()).toMatchObject({ accepts: [{ amount: "500000" }, { amount: "250000" }] });
    expect(await (await pay(path)).json()).toEqual(evidence);
    expect(settle).toHaveBeenCalledOnce();
    vi.spyOn(console, "error").mockImplementation(() => {});
    oracle.status.mockRejectedValue(new Error("RPC failed"));
    oracle.evaluate.mockRejectedValue(new Error("RPC failed"));
    expect(await (await pay(path)).json()).toEqual(evidence);
    expect(agent.selected()).toBe("tUSDC");
    expect(settle).toHaveBeenCalledTimes(2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it("rejects a missing transaction at both the API and the in-process Stellar facilitator", async () => {
  const { request, server, verify, settle } = await fixture();
  verify.mockRestore();
  const { accepts } = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  const payload = { x402Version: 2, accepted: accepts[0], payload: {} };
  expect((await server.verifyPayment(payload, accepts[0])).isValid).toBe(false);
  const header = encodePaymentSignatureHeader(payload);
  const res = await request(url, { headers: { "payment-signature": header } });
  expect(res.status).toBe(402);
  expect(settle).not.toHaveBeenCalled();
});

it("rejects offers outside agent spending limits or directed to another account", async () => {
  const { request, agent } = await fixture();
  const offer = decodePaymentRequiredHeader((await request(url)).headers.get("payment-required")!);
  for (const change of [{ amount: "10000001" }, { payTo: Keypair.random().publicKey() }]) {
    const accepts = offer.accepts.map(r => ({ ...r, ...change }));
    await expect(agent.client.createPaymentPayload({ ...offer, accepts })).rejects.toThrow();
  }
});
