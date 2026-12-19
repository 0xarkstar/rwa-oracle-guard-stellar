import { readFile } from "node:fs/promises";
import { Networks, Transaction } from "@stellar/stellar-sdk";
import {
  decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader,
} from "@x402/core/http";
import { ExpressAdapter, type x402ResourceServer } from "@x402/express";
import express, { type Request, type Response, type ErrorRequestHandler } from "express";
import type { Deployment } from "./config.js";
import { type guard, GuardSimulationError, signal, type Report } from "./guard.js";
import { offers } from "./payments.js";

export function app(ids: Deployment, oracle: ReturnType<typeof guard>, server: x402ResourceServer,
  prices: { signal: bigint; evidence: bigint }, evidenceDir = new URL("../../agent/evidence/", import.meta.url)) {
  const api = express();
  api.disable("etag");
  const quote = offers(ids);
  const seen = new Set<string>();

  async function treasuryReport(method: "status" | "evaluate") {
    try {
      return await oracle[method]("tUSTRY");
    } catch (error) {
      const cause = error instanceof GuardSimulationError ? "simulation failed" : "RPC read failed";
      console.error(`Guard ${method}(tUSTRY) ${cause}`);
      return undefined;
    }
  }

  async function paid(req: Request, res: Response, price: bigint, load: (treasury?: Report) => Promise<unknown>) {
    res.set("Cache-Control", "private, no-store");
    const adapter = new ExpressAdapter(req);
    const [stored, live] = await Promise.all([treasuryReport("status"), treasuryReport("evaluate")]);
    const options = quote(price, stored?.state[0] === "Normal" ? live : undefined);
    const requirements = await server.buildPaymentRequirementsFromOptions(options, {});
    async function challenge(error: string) {
      const required = await server.createPaymentRequiredResponse(requirements,
        { url: adapter.getUrl(), mimeType: "application/json" }, error);
      res.set("PAYMENT-REQUIRED", encodePaymentRequiredHeader(required)).status(402).json(required);
    }

    const header = adapter.getHeader("PAYMENT-SIGNATURE");
    if (!header) return challenge("Payment required");
    let payload;
    try {
      payload = decodePaymentSignatureHeader(header);
    } catch {
      return challenge("Invalid payment header");
    }
    const match = payload?.x402Version === 2 && server.findMatchingRequirements(requirements, payload);
    const transaction = payload.payload?.transaction;
    if (!match || typeof transaction !== "string") return challenge("Invalid payment");
    let hash;
    try {
      hash = Buffer.from(new Transaction(transaction, Networks.TESTNET).hash()).toString("hex");
    } catch {
      return challenge("Invalid transaction");
    }
    if (seen.has(hash)) return challenge("Duplicate payment");
    seen.add(hash);
    try {
      if (!(await server.verifyPayment(payload, match)).isValid) return challenge("Invalid payment");
      const result = await load(stored ?? live);
      const receipt = await server.settlePayment(payload, match);
      res.set("PAYMENT-RESPONSE", encodePaymentResponseHeader(receipt));
      if (!receipt.success) return challenge("Settlement failed");
      res.json(result);
    } finally {
      setTimeout(() => seen.delete(hash), match.maxTimeoutSeconds * 1000).unref();
    }
  }

  api.get("/v1/health", (_req, res) => res.json({ ok: true }));
  api.head(["/v1/signal/:asset", "/v1/evidence/:hash"], (_req, res) => res.sendStatus(405));
  api.get("/v1/signal/:asset", async (req, res) => {
    const { asset } = req.params;
    if (!oracle.supports(asset)) return res.sendStatus(404);
    await paid(req, res, prices.signal, async treasury => {
      const report = asset === "tUSTRY" ? treasury : await oracle.status(asset);
      if (!report) throw new Error("Guard report unavailable");
      return { asset, ...signal(report), rounds: await oracle.history(asset, report.timestamp) };
    });
  });
  api.get("/v1/evidence/:hash", async (req, res) => {
    const { hash } = req.params;
    if (!/^[a-f0-9]{64}$/.test(hash)) return res.sendStatus(404);
    let evidence;
    try {
      evidence = JSON.parse(await readFile(new URL(hash + ".json", evidenceDir), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return res.sendStatus(404);
      throw error;
    }
    await paid(req, res, prices.evidence, async () => evidence);
  });
  const failed: ErrorRequestHandler = (_error, _req, res, _next) => {
    res.status(503).json({ error: "Signal or payment service unavailable" });
  };
  api.use(failed);
  return api;
}
