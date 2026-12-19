import { Address, Keypair, scValToNative } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import * as rpc from "../src/deploy/rpc.js";
import * as plan from "../src/deploy/plan.js";
import { deployment, roles, type Keys } from "../src/testnet.js";

afterEach(() => vi.restoreAllMocks());

it("prints three stored reports, open counts, pool and both market states as JSON without keys", async () => {
  const keys = Object.fromEntries(roles.map(role => [role, Keypair.random()])) as Keys;
  const id = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
  const d = {
    ...deployment(keys, "deployed"),
    contracts: { guard: id(1), challenge: id(2), predictionMarket: id(3), sdexFeed: id(4), secondaryFeed: id(5) },
    markets: { guard: "7", naive: "8", closeTs: 900, expiryTs: 1500 },
  };
  vi.spyOn(plan, "loadDeployment").mockReturnValue(d);
  vi.spyOn(rpc, "read").mockImplementation(async (_, contract, method, arg) => {
    if (method === "status" && contract === d.contracts.guard) {
      return {
        state: ["Caution"], reasons: 512, price: plan.scale, nav_usd: null,
        median: plan.scale + 1n, sources_fresh: 1, sources_total: 2, timestamp: 900n,
      };
    }
    if (method === "pool" && contract === d.contracts.challenge) return 500000000n;
    if (method === "open_count" && contract === d.contracts.challenge) return 2;
    if (method === "market" && contract === d.contracts.predictionMarket) {
      return { status: [scValToNative(arg) === 7n ? "Deferred" : "Open"], spec: { question: "fixture" } };
    }
    throw new Error("Unexpected read");
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const argv = process.argv;
  try {
    process.argv = ["node", "status", "--json"];
    await import("../src/status.js");
  } finally {
    process.argv = argv;
  }
  expect(log).toHaveBeenCalledTimes(1);
  const result = JSON.parse(log.mock.calls[0][0]);
  expect(Object.keys(result.assets)).toEqual(["tUSTRY", "CETES", "XLM"]);
  expect(result.assets.tUSTRY).toEqual({
    state: "Caution", reasons: ["THIN_MARKET"], price: "1.00000000000000", nav: null,
    median: "1.00000000000001", fresh: 1, total: 2, timestamp: 900,
  });
  expect(result.challenge).toEqual({ pool: "50.0000000", open: { tUSTRY: 2, CETES: 2, XLM: 2 } });
  expect(result.markets).toMatchObject({ guard: { id: "7", state: "Deferred" }, naive: { id: "8", state: "Open" } });
});
