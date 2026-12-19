import { Address, Keypair, type Horizon, type rpc, type xdr } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import type { Deployment, Instance } from "../src/deploy/plan.js";
import type { KeyRole } from "../src/testnet.js";

vi.mock("node:fs", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs")>(), readFileSync: vi.fn(), writeFileSync: vi.fn(), renameSync: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

const perpSteps = ["perpLite.create_market guard", "perpLite.create_market naive",
  "perpLite.deposit guard", "perpLite.deposit naive"];
const optionSteps = ["optionLite.create_series guard", "optionLite.create_series naive"];

async function run(mode: "upgrade" | "extend" | "reuse" | "markets" | "deposit" | "series", interrupted = false) {
  const marketsOnly = mode === "markets" || mode === "series";
  const plan = await import("../src/deploy/plan.js");
  const chain = await import("../src/deploy/rpc.js");
  const wasm = await import("../src/deploy/wasm.js");
  const market = await import("../src/market.js");
  const testnet = await import("../src/testnet.js");
  const keys = Object.fromEntries(testnet.keyRoles.map(role => [role, Keypair.random()])) as
    Record<KeyRole, Keypair>;
  const ids = Object.fromEntries(plan.instances.map((name, i) =>
    [name, Address.contract(Buffer.alloc(32, i + 1)).toString()])) as Record<Instance, string>;
  const { perpLite, optionLite, ...contracts } = ids;
  const perpMarkets = { guard: "5", naive: "6" };
  const oldSeries = { guard: "1", naive: "2", expiryTs: 900 };
  const oldMarkets = { ...oldSeries, closeTs: 300 };
  const d: Deployment = {
    ...testnet.deployment(keys, "deployed"), contracts,
    markets: oldMarkets,
    consumers: marketsOnly || mode === "reuse" ? { perpLite, optionLite, perpMarkets, optionSeries: oldSeries } : {},
  };
  if (mode === "markets" && interrupted) {
    d.pending = { contracts: ids, completed: [], marketsOnly, perpMarkets,
      markets: { guard: "9", closeTs: 1200, expiryTs: 1500 } };
  }
  if (mode === "deposit") {
    d.pending = { contracts: ids, completed: ["perpLite.deposit guard"], consumersOnly: true, perpMarkets };
  }
  if (mode === "series") {
    d.pending = { contracts: ids, completed: [], marketsOnly, perpMarkets,
      optionSeries: interrupted ? { guard: "7", naive: "8" } : { guard: "7" },
      markets: { guard: "3", naive: "4", closeTs: 1200, expiryTs: 1500 } };
  }
  if (mode === "upgrade") for (const role of testnet.newRoles) delete d.publicKeys[role];
  vi.spyOn(plan, "loadDeployment").mockReturnValue(d);
  const load = vi.spyOn(testnet, "loadKeys").mockReturnValue(keys);
  const fund = vi.spyOn(testnet, "fundedAccount").mockResolvedValue({} as Horizon.AccountResponse);
  const encode = vi.fn((_method: string, _args: object) => [] as xdr.ScVal[]);
  const module = {
    hash: Buffer.alloc(32), wasm: Buffer.alloc(10),
    spec: { entries: [], funcArgsToScVals: encode, getFunc: () => ({ inputs: [{}, {}, { name: "delay" }] }) },
  };
  const build = vi.spyOn(wasm, "loadWasm").mockReturnValue({
    guard: module, challenge: module, prediction_market: module, mocks: module, perp_lite: module, option_lite: module,
  } as unknown as ReturnType<typeof wasm.loadWasm>);
  vi.spyOn(chain, "codeHash").mockResolvedValue(module.hash.toString("hex"));
  const closeTime = mode === "series" && interrupted ? "1500" : "1200";
  vi.spyOn(chain.server, "getLatestLedger").mockResolvedValue({ closeTime } as rpc.Api.GetLatestLedgerResponse);
  vi.spyOn(chain, "read").mockImplementation(async (_, __, method) =>
    method === "decimals" ? 8 : { price: 100000000n });
  const book = { bestAsk: "1.01", bestBid: "0.99", depthUsd: "5", trades24h: 2,
    volume24hUsd: "2", uniqueTraders24h: 2, ts: 1200 };
  vi.spyOn(market, "getMarketSnapshot")
    .mockResolvedValueOnce({ ...book, trades24h: 0, volume24hUsd: "0" }).mockResolvedValue(book);
  const steps: string[] = [];
  vi.spyOn(chain, "writer").mockReturnValue(async (key, _, step) => {
    steps.push(step);
    if (step.includes("Lite")) expect(key.publicKey()).toBe(d.publicKeys.distributor);
    if (step.startsWith("deploy ")) return ids[step.slice(7) as Instance];
    if (step.startsWith("perpLite.create_market")) return step.endsWith("guard") ? 5n : 6n;
    if (step.startsWith("optionLite.create_series")) return step.endsWith("guard") ? 7n : 8n;
    if (step.startsWith("NAV tUSTRY ")) expect(key.publicKey()).toBe(d.publicKeys[step.split(" ")[2]]);
    if (step === "guard.post_snapshot") expect(key.publicKey()).toBe(d.publicKeys.attester);
    if (step === "create guard") return 3n;
    if (step === "create naive") return 4n;
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const argv = process.argv;
  try {
    process.argv = ["node", "deploy", ...(marketsOnly ? ["--markets"] : []), "--expiry-mins", "15"];
    await import("../src/deploy.js");
  } finally {
    process.argv = argv;
  }
  expect(load).toHaveBeenCalledBefore(build);
  expect(d.pending).toBeUndefined();
  expect(d.contracts).toEqual(contracts);
  const expiryTs = mode === "series" ? 1500 : 2100;
  expect(d.markets).toEqual(marketsOnly || mode === "upgrade" ?
    { guard: "3", naive: "4", expiryTs, closeTs: mode === "series" ? 1200 : 1650 } : oldMarkets);
  expect(d.consumers).toEqual({ perpLite, optionLite, perpMarkets,
    optionSeries: mode === "reuse" ? oldSeries : { guard: "7", naive: "8", expiryTs } });
  return { d, steps, encode, fund };
}

it("upgrades roles, finalizes before attestation and collects both signed NAV votes", async () => {
  const { d, steps, encode, fund } = await run("upgrade");
  const admin = d.publicKeys.distributor;
  expect(encode.mock.calls.filter(([method, args]) => method === "__constructor" &&
    (args as { admin: string }).admin === admin)).toHaveLength(2);
  for (const id of [5n, 6n]) expect(encode).toHaveBeenCalledWith("deposit", { admin, id, amount: 2000000000n });
  expect(encode).toHaveBeenCalledWith("create_series", { admin, spec: expect.objectContaining({ expiry_ts: 2100n }) });
  expect(fund.mock.calls.map(call => call[1])).toEqual([d.publicKeys.navPublisher2, d.publicKeys.guardian]);
  expect(encode).toHaveBeenCalledWith("__constructor", {
    admin: d.publicKeys.admin, guardian: d.publicKeys.guardian, delay: 300n,
  });
  expect(steps.slice(steps.indexOf("challenge.init"))).toEqual([
    "challenge.init", "configure tUSTRY", "configure CETES", "configure XLM", "guard.finalize_setup",
    "renew demo trades", "sdexFeed.set_sep", "secondaryFeed.set_sep", "guard.post_snapshot",
    "NAV tUSTRY navPublisher", "NAV tUSTRY navPublisher2", "NAV CETES", "challenge.fund",
    "refresh tUSTRY", "refresh CETES", "refresh XLM", ...perpSteps, "create guard", "create naive", ...optionSteps,
  ]);
  expect(encode).toHaveBeenCalledWith("post_snapshot", expect.objectContaining({ attester: d.publicKeys.attester }));
  const votes = encode.mock.calls.filter(([name]) => name === "publish_nav");
  expect(votes.map(([, args]) => (args as { publisher: string }).publisher))
    .toEqual([d.publicKeys.navPublisher, d.publicKeys.navPublisher2, d.publicKeys.navPublisher]);
});

it.each([false, true])("creates prediction and call pairs only on --markets (closed partial pair: %s)", async interrupted => {
  const { steps, fund } = await run("markets", interrupted);
  expect(steps).toEqual(["create guard", "create naive", ...optionSteps]);
  expect(fund).not.toHaveBeenCalled();
});

it("extends a verified guard deployment without repeating setup or challenge funding", async () => {
  expect((await run("extend")).steps).toEqual([
    "upload perp_lite", "deploy perpLite", "upload option_lite", "deploy optionLite", ...perpSteps, ...optionSteps,
  ]);
});

it("reuses a complete deployment without any writes", async () => {
  expect((await run("reuse")).steps).toEqual([]);
});

it("resumes after one LP deposit without funding it twice", async () => {
  expect((await run("deposit")).steps).toEqual(["perpLite.deposit naive", ...optionSteps]);
});

it("resumes one pending series after betting closes without duplicating writer collateral", async () => {
  expect((await run("series")).steps).toEqual(["optionLite.create_series naive"]);
});

it("publishes a confirmed pair after expiry without locking more collateral", async () => {
  expect((await run("series", true)).steps).toEqual([]);
});

it("adds two roles to an eight-role key file and reuses them on restart", async () => {
  const fs = await import("node:fs");
  const { loadKeys, deployment, roles } = await import("../src/testnet.js");
  const original = [...roles, "admin"].map(role => [role, Keypair.random()] as const);
  const fixture = Object.fromEntries(original.map(([role, key]) => [role, key.secret()]));
  vi.mocked(fs.readFileSync).mockReturnValueOnce(JSON.stringify(fixture));
  const upgraded = deployment(loadKeys(false, true), "deployed");
  for (const [role, key] of original) expect(upgraded.publicKeys[role]).toBe(key.publicKey());
  expect(new Set(Object.values(upgraded.publicKeys)).size).toBe(10);
  const [, data, options] = vi.mocked(fs.writeFileSync).mock.calls.at(-1)!;
  expect(options).toEqual({ mode: 0o600, flag: "wx" });
  vi.mocked(fs.readFileSync).mockReturnValueOnce(String(data));
  expect(deployment(loadKeys(false), "deployed")).toEqual(upgraded);
});
