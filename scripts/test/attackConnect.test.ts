import { Address, Keypair } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../src/testnet.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/testnet.js")>();
  return {
    ...actual,
    loadKeys: vi.fn(() => { throw new Error("keys must not be read"); }),
  };
});

import { connect } from "../src/attack/testnet.js";
import type { Run } from "../src/attack/record.js";
import { deployment, loadKeys, roles, type Keys } from "../src/testnet.js";

afterEach(() => vi.clearAllMocks());

function fixture() {
  const keys = Object.fromEntries(roles.map(role => [role, Keypair.random()])) as Keys;
  const id = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
  const d = {
    ...deployment(keys, "deployed"),
    contracts: { guard: id(1), challenge: id(2), predictionMarket: id(3), sdexFeed: id(4), secondaryFeed: id(5) },
  };
  const record: Run = {
    scenario: "weekend-fx", network: "testnet", startedAt: "2026-12-20T00:00:00.000Z",
    asset: d.etherfuseSandbox.assets.CETES.sacId, contracts: d.contracts,
    transactions: [], watcher: [], guard: {}, reactions: {}, observations: {},
    status: "incomplete", step: "start", cleanupErrors: [],
  };
  return { d, record };
}

it("connects read-only scenarios without loading local keys", async () => {
  const { d, record } = fixture();
  const c = connect(record, d, true);
  expect(loadKeys).not.toHaveBeenCalled();
  await expect(c.call("guard refresh", "agent", d.contracts.guard, "refresh", c.asset))
    .rejects.toThrow("Read-only replay cannot sign transactions");
  await expect(c.seed("seed")).rejects.toThrow("Read-only replay cannot sign transactions");
  expect(loadKeys).not.toHaveBeenCalled();
});

it("requires local keys for replay scenarios that send transactions", () => {
  const { d, record } = fixture();
  expect(() => connect(record, d)).toThrow("keys must not be read");
  expect(loadKeys).toHaveBeenCalledTimes(1);
});
