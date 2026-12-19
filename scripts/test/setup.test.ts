import { Horizon, Keypair } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { buildSetup, seedStage, setupTransaction } from "../src/setup.js";
import { deployment, roles, type Keys, type Role } from "../src/testnet.js";

const keys = Object.fromEntries(roles.map(role => [role, Keypair.random()])) as Keys;
const config = deployment(keys, "prepared");

function accounts(seeded: boolean) {
  return Object.fromEntries(roles.map(role => {
    const id = keys[role].publicKey();
    const data = role === "issuer" ? { tUSTRY: "mock", tUSDC: "mock" }
      : role === "marketMaker" ? { "tUSTRY-tUSDC-seeded": "MQ==" } : {};
    const balances = Object.values(config.assets).map(asset => ({
      asset_type: "credit_alphanum12", asset_code: asset.code, asset_issuer: asset.issuer,
      balance: role === "distributor" ? "10000.0000000" : "100.0000000",
    }));
    return [role, new Horizon.AccountResponse({
      id, account_id: id, sequence: "1", data_attr: seeded ? data : {},
      flags: { auth_required: !seeded, auth_revocable: seeded, auth_clawback_enabled: seeded },
      balances: seeded && role !== "issuer" ? balances : [],
    } as Horizon.ServerApi.AccountRecord)];
  })) as Record<Role, Horizon.AccountResponse>;
}

it("plans independent single-source transactions in order with per-role sequences", () => {
  const fresh = accounts(false);
  const plan = buildSetup(fresh, "empty");
  expect(plan.map(p => [p.role, p.operations.length])).toEqual([
    ["issuer", 3], ...roles.slice(1).map(role => [role, 2]),
    ["issuer", 12], ["marketMaker", 4], ["trader", 2], ["marketMaker", 1],
  ]);
  const txs = plan.map(item => {
    const tx = setupTransaction(fresh, item);
    expect(tx.signatures).toHaveLength(0);
    expect(tx.source).toBe(config.publicKeys[item.role]);
    expect(tx.fee).toBe(String(200000 * tx.operations.length));
    for (const op of tx.operations) expect(op.source ?? tx.source).toBe(tx.source);
    return tx;
  });
  expect(txs.map(tx => tx.sequence)).toEqual(["2", "2", "2", "2", "2", "2", "2", "3", "3", "3", "4"]);
  expect(txs[0].operations).toMatchObject([
    { type: "setOptions", clearFlags: 1, setFlags: 10 },
    { type: "manageData", name: "tUSTRY" },
    { type: "manageData", name: "tUSDC" },
  ]);
  for (const tx of txs.slice(1, 7)) {
    expect(tx.operations).toMatchObject([
      { type: "changeTrust", source: tx.source, line: { code: "tUSTRY" } },
      { type: "changeTrust", source: tx.source, line: { code: "tUSDC" } },
    ]);
  }
  expect(txs[7].operations).toMatchObject(roles.slice(1).flatMap(role =>
    ["tUSTRY", "tUSDC"].map(code => ({
      type: "payment", destination: config.publicKeys[role], asset: { code },
      amount: role === "distributor" ? "10000.0000000" : "100.0000000",
    }))));
  expect(txs[8].operations).toMatchObject([
    { type: "manageSellOffer", price: "1.01" },
    { type: "manageBuyOffer", price: "0.99" },
    { type: "manageSellOffer", price: "1.02" },
    { type: "manageBuyOffer", price: "0.98" },
  ]);
  const { trader } = config.publicKeys;
  expect(txs[9].operations).toMatchObject([
    { type: "pathPaymentStrictReceive", destination: trader, destAmount: "1.0000000" },
    { type: "pathPaymentStrictReceive", destination: trader, destAmount: "0.9900000" },
  ]);
  expect(txs[10].operations).toMatchObject([{ type: "manageData", name: "tUSTRY-tUSDC-seeded" }]);
});

it("resumes after trust creation without paying funded lines again", () => {
  const partial = accounts(true);
  delete partial.marketMaker.data_attr["tUSTRY-tUSDC-seeded"];
  partial.attester.balances[0].balance = "0.0000000";
  partial.agent.balances.pop();
  const txs = buildSetup(partial, "empty").map(p => setupTransaction(partial, p));
  expect(txs[0].operations).toMatchObject([{ type: "changeTrust", source: config.publicKeys.agent }]);
  expect(txs[1].operations).toMatchObject([
    { type: "payment", destination: config.publicKeys.attester, asset: { code: "tUSTRY" } },
    { type: "payment", destination: config.publicKeys.agent, asset: { code: "tUSDC" } },
  ]);
});

const horizon = new Horizon.Server("https://example.invalid");
afterEach(() => vi.unstubAllGlobals());

it("resumes after each DEX batch using only successful transactions by the expected role", async () => {
  const partial = accounts(true);
  delete partial.marketMaker.data_attr["tUSTRY-tUSDC-seeded"];
  const plan = buildSetup(partial, "empty");
  expect(plan.map(p => p.role)).toEqual(["marketMaker", "trader", "marketMaker"]);
  const history = [
    { source_account: config.publicKeys.agent, memo: plan[1].memo, memo_type: "text", successful: true },
    { source_account: config.publicKeys.trader, memo: plan[1].memo, memo_type: "text", successful: false },
  ];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    const page = Number(url.searchParams.get("cursor"));
    return Response.json({
      _embedded: { records: history.slice(page, page + 1) },
      _links: { next: { href: url.pathname + "?cursor=" + (page + 1) } },
    });
  });
  expect(await seedStage(horizon, partial)).toBe("empty");
  for (const [index, item] of plan.slice(0, 2).entries()) {
    const tx = setupTransaction(partial, item);
    history.push({
      source_account: tx.source, memo: Buffer.from(tx.memo.value!).toString(), memo_type: "text", successful: true,
    });
    const remaining = buildSetup(partial, await seedStage(horizon, partial));
    expect(remaining.map(p => p.step)).toEqual(plan.slice(index + 1).map(p => p.step));
  }
});

it("skips a completed setup and repairs only a missing trustline and distribution", async () => {
  const existing = accounts(true);
  const stage = await seedStage(horizon, existing);
  expect(buildSetup(existing, stage)).toEqual([]);
  const missing = existing.attester.balances.pop()!;
  const repair = buildSetup(existing, stage);
  expect(repair.map(p => p.role)).toEqual(["attester", "issuer"]);
  expect(repair.flatMap(p => setupTransaction(existing, p).operations.map(op => op.type)))
    .toEqual(["changeTrust", "payment"]);
  existing.attester.balances.push({ ...missing, balance: "0.0000000" });
  expect(buildSetup(existing, stage).map(p => p.role)).toEqual(["issuer"]);
});

it("publishes only public role addresses and deterministic SAC IDs", () => {
  for (const role of roles) expect(config.publicKeys[role]).toBe(keys[role].publicKey());
  expect(JSON.stringify(config)).not.toMatch(/S[A-Z2-7]{55}/);
  expect(deployment(keys, "deployed").assets).toEqual(config.assets);
});
