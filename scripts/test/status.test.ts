import { Address, Keypair, scValToNative } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { deployment, roles, type Keys } from "../src/testnet.js";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])("prints stored reports and market states without keys (consumers: %s)", async deployed => {
  vi.resetModules();
  const rpc = await import("../src/deploy/rpc.js");
  const plan = await import("../src/deploy/plan.js");
  const keys = Object.fromEntries(roles.map(role => [role, Keypair.random()])) as Keys;
  const id = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
  const d = {
    ...deployment(keys, "deployed"),
    contracts: { guard: id(1), challenge: id(2), predictionMarket: id(3), sdexFeed: id(4), secondaryFeed: id(5) },
    markets: { guard: "7", naive: "8", closeTs: 900, expiryTs: 1500 },
    consumers: deployed ? {
      perpLite: id(6), optionLite: id(7), perpMarkets: { guard: "2", naive: "3" },
      optionSeries: { guard: "4", naive: "5", expiryTs: 1500 },
    } : {},
  };
  vi.spyOn(plan, "loadDeployment").mockReturnValue(d);
  vi.spyOn(rpc, "read").mockImplementation(async (_, contract, method, arg, user) => {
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
    if (method === "market" && contract === id(6)) return { vault: scValToNative(arg) === 2n ? 2000000000n : 1n };
    if (method === "position" && contract === id(6)) {
      return scValToNative(arg) === 2n && scValToNative(user) === d.publicKeys.trader ? { size: 1n } : null;
    }
    if (method === "series" && contract === id(7)) {
      return { status: scValToNative(arg) === 4n ? ["Deferred"] : ["Settled", plan.scale] };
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
  expect(result.consumers).toEqual(deployed ? {
    positionScope: "deployment publicKeys",
    perp: {
      guard: { id: "2", vault: "200.0000000", openPositions: 1 },
      naive: { id: "3", vault: "0.0000001", openPositions: 0 },
    },
    options: { guard: { id: "4", status: "Deferred" }, naive: { id: "5", status: "Settled" } },
  } : undefined);
});
