import { Address, Asset, Contract, Horizon, Operation, xdr } from "@stellar/stellar-sdk";
import { address, i128, u32 } from "../attack/testnet.js";
import type { Transaction } from "../attack/record.js";
import { loadDeployment } from "../deploy/plan.js";
import { codeHash, read, server } from "../deploy/rpc.js";
import { demoAssets, fundedAccount, loadBlendKeys, loadKeys, network } from "../testnet.js";
import {
  balance, bytes, client, customContractId, deployOnce, published, readPositions, saveDeployment, sha256, sides, str, struct,
  submitArgs, vec, type BlendClient, type BlendDeployment, type WithBlend,
} from "./chain.js";
import { amount, units } from "./market.js";
import { backstopThreshold } from "./math.js";
import { backstop, lenderDeposit, poolSettings, reserveSettings } from "./plan.js";

const note = "Blend v2 contracts deployed by us from the Wasm hashes Blend published on testnet, " +
  "with a mock backstop token (tBLND, tBUSD). blendAdmin owns both pools.";

export type PoolPlan = { pool: typeof poolSettings; reserves: typeof reserveSettings };
function reserveArg(r: typeof reserveSettings.collateral) {
  const { supply_cap, enabled, ...numbers } = r;
  return struct({
    ...Object.fromEntries(Object.entries(numbers).map(([key, value]) => [key, u32(value)])),
    supply_cap: i128(supply_cap), enabled: xdr.ScVal.scvBool(enabled),
  });
}

type Admin = ReturnType<typeof loadBlendKeys>["blendAdmin"];
// Blend refuses to queue a reserve twice. If it can be set, a stopped run has queued it.
export async function addReserve(c: Pick<BlendClient, "attempt" | "call">, admin: Admin, pool: string, name: string,
  asset: string, config: xdr.ScVal) {
  if (!(await c.attempt(admin.publicKey(), pool, "set_reserve", address(asset))).ok) {
    await c.call("queue " + name, admin, pool, "queue_set_reserve", address(asset), config);
  }
  await c.call("set " + name, admin, pool, "set_reserve", address(asset));
}
export const deployer = (c: BlendClient, admin: Admin, save: () => void) => (label: string, saved: string | undefined,
  store: (id: string) => void, id: string, method: string, ...args: xdr.ScVal[]) => deployOnce(saved, {
  predict: async () => {
    const result = await c.attempt(admin.publicKey(), id, method, ...args);
    if (!result.ok) throw new Error(`${label}: ${result.error}`);
    return result.value as string;
  },
  exists: async address => !!await codeHash(address),
  save: address => { store(address); save(); },
  deploy: async () => await c.call(label, admin, id, method, ...args) as string,
});

// Deploys a pool with the settings every pool here shares, or finishes one, until it can lend.
export async function preparePool({ c, admin, blend, save, plan = { pool: poolSettings, reserves: reserveSettings } }: {
  c: BlendClient; admin: Admin; blend: BlendDeployment; save: () => void; plan?: PoolPlan;
}, name: string, oracle: string, saved?: string, pending?: { salt: string; store: (id: string) => void }) {
  const adminId = admin.publicKey();
  const { poolFactory, backstop: backstopId, comet } = blend;
  if (!poolFactory || !backstopId || !comet) throw new Error("Run blend -- setup first");
  const query = (id: string, method: string, ...args: xdr.ScVal[]) => read(adminId, id, method, ...args);
  if (!pending && !saved) throw new Error(`Missing ${name} pool`);
  const pool = !pending ? saved! : await deployer(c, admin, save)(`pool factory deploy ${name}`,
    saved, pending.store, poolFactory, "deploy",
    address(adminId), str(plan.pool.name), bytes(sha256(pending.salt)), address(oracle),
    u32(plan.pool.bstop_rate), u32(plan.pool.max_positions), i128(plan.pool.min_collateral));
  if (await codeHash(pool) !== published.lendingPoolV2.hash || !await query(poolFactory, "is_pool", address(pool))) {
    throw new Error(`${name} pool does not run Blend's published pool code`);
  }
  const listed = await query(pool, "get_reserve_list") as string[];
  for (const kind of ["collateral", "borrowable"] as const) {
    if (listed.includes(blend[kind])) continue;
    await addReserve(c, admin, pool, `${kind} reserve ${name}`, blend[kind], reserveArg(plan.reserves[kind]));
  }
  let backing = await query(backstopId, "pool_data", address(pool)) as { tokens: bigint; blnd: bigint; usdc: bigint };
  if (!backing.tokens) {
    if (await balance(adminId, comet, adminId) < backstop.lpPerPool) {
      await c.call(`mint backstop LP ${name}`, admin, comet, "join_pool", i128(backstop.lpPerPool),
        vec(backstop.balances.map(i128)), address(adminId));
    }
    await c.call(`backstop deposit ${name}`, admin, backstopId, "deposit",
      address(adminId), address(pool), i128(backstop.lpPerPool));
    backing = await query(backstopId, "pool_data", address(pool)) as typeof backing;
  }
  if (backstopThreshold(backing) < 10_000_000n) throw new Error(`${name} pool backstop is below Blend's threshold`);
  if ((await query(pool, "get_config") as { status: number }).status !== 0) {
    await c.call(`set_status Active ${name}`, admin, pool, "set_status", u32(0));
  }
  return pool;
}

// Our own backstop token, pool factory and backstop, from Blend's published code. One set per admin account and salt.
export async function prepareInstance({ c, admin, blend, save, salt = "rwa-oracle-guard" }: {
  c: BlendClient; admin: Admin; blend: BlendDeployment; save: () => void; salt?: string;
}) {
  const adminId = admin.publicKey();
  const { tBLND, tBUSD } = blend.tokens;

  // Our stand-in for Blend's BLND/USDC LP token. blendAdmin issues both sides, so it needs no balance.
  for (const asset of [new Asset("tBLND", adminId), new Asset("tBUSD", adminId)]) {
    const sac = new Contract(asset.contractId(network.networkPassphrase));
    if (!(await server.getLedgerEntries(sac.getFootprint())).entries.length) {
      await c.send("deploy SAC " + asset.code, admin, Operation.createStellarAssetContract({ asset }));
    }
  }
  const deploy = deployer(c, admin, save);
  const comet = await deploy("Comet factory new_c_pool", blend.comet, id => { blend.comet = id; },
    published.cometFactory.id, "new_c_pool",
    bytes(sha256(salt + " comet")), address(adminId), vec([address(tBLND), address(tBUSD)]),
    vec(backstop.weights.map(i128)), vec(backstop.balances.map(i128)), i128(backstop.fee));

  // The factory and the backstop name each other, so both addresses are fixed first.
  const salts = { poolFactory: sha256(salt + " pool factory"), backstop: sha256(salt + " backstop") };
  const factoryId = customContractId(adminId, salts.poolFactory);
  const backstopId = customContractId(adminId, salts.backstop);
  const create = (label: string, hash: string, salt: Uint8Array, constructorArgs: xdr.ScVal[]) =>
    c.send(label, admin, Operation.createCustomContract({
      address: Address.fromString(adminId), wasmHash: Buffer.from(hash, "hex"), salt, constructorArgs,
    }));
  if (!await codeHash(factoryId)) {
    await create("deploy Blend pool factory", published.poolFactoryV2.hash, salts.poolFactory, [struct({
      backstop: address(backstopId), blnd_id: address(tBLND), pool_hash: bytes(Buffer.from(published.lendingPoolV2.hash, "hex")),
    })]);
  }
  blend.poolFactory = factoryId;
  if (!await codeHash(backstopId)) {
    // Only emissions use the emitter. These pools have none.
    await create("deploy Blend backstop", published.backstopV2.hash, salts.backstop, [
      address(comet), address(published.emitter.id), address(tBLND), address(tBUSD), address(factoryId), vec([]),
    ]);
  }
  blend.backstop = backstopId;
  save();
}

export async function setup(fresh: boolean) {
  const d: WithBlend = loadDeployment();
  if (!d.contracts) throw new Error("Run testnet deploy first");
  const transactions: Transaction[] = d.blend?.setup ?? [];
  const save = () => saveDeployment(d);
  const c = client(transactions, label => console.log(label), save);

  for (const [name, { id, hash }] of Object.entries(published)) {
    if (await codeHash(id) !== hash) throw new Error(`Blend's published ${name} is missing or changed on testnet`);
  }

  const keys = loadBlendKeys(true);
  const { blendAdmin: admin, blendLender: lender, blendAttacker: attacker, blendAttacker2: second, blendBorrower: borrower } = keys;
  const adminId = admin.publicKey();
  const horizon = new Horizon.Server(network.horizonUrl);
  for (const key of Object.values(keys)) await fundedAccount(horizon, key.publicKey());

  const mocks = { tBLND: new Asset("tBLND", adminId), tBUSD: new Asset("tBUSD", adminId) };
  const cetes = new Asset("CETES", d.etherfuseSandbox.issuer);
  const blend: BlendDeployment = d.blend ??= {
    note, publicKeys: Object.fromEntries(Object.entries(keys).map(([role, key]) => [role, key.publicKey()])),
    tokens: {
      tBLND: mocks.tBLND.contractId(network.networkPassphrase),
      tBUSD: mocks.tBUSD.contractId(network.networkPassphrase),
    },
    collateral: d.assets.tUSTRY.sacId, borrowable: d.etherfuseSandbox.assets.CETES.sacId,
    setup: transactions,
  };
  if (blend.publicKeys.blendAdmin !== adminId) throw new Error("Blend role keys differ from deployments/testnet.json");
  if (cetes.contractId(network.networkPassphrase) !== blend.borrowable) throw new Error("Unexpected CETES contract");
  await prepareInstance({ c, admin, blend, save });

  if (fresh || !blend.pools) blend.pending ??= { salt: String(Date.now()), pools: {} };
  const pools = blend.pending?.pools ?? blend.pools!;
  for (const side of sides) {
    // Finished pairs have no pending salt and are never deployed again.
    pools[side] = await preparePool({ c, admin, blend, save }, side, side === "guard" ? d.contracts.guard : d.contracts.sdexFeed,
      pools[side], blend.pending && { salt: `${blend.pending.salt} ${side}`, store: id => { pools[side] = id; } });
  }

  // The issuer only signs payments that blendAdmin submits.
  const demo = demoAssets(d.publicKeys.issuer);
  // The first attacker account buys the resting asks, for 9.14 tUSDC on 2026-12-22.
  const needs = [
    { key: lender, assets: [cetes] }, { key: attacker, assets: [demo.tUSTRY, demo.tUSDC, cetes] },
    { key: second, assets: [demo.tUSTRY, demo.tUSDC] },
    { key: borrower, assets: [demo.tUSTRY, cetes] },
  ];
  const line = async (id: string, asset: Asset) => (await horizon.loadAccount(id)).balances.find(b =>
    "asset_code" in b && b.asset_code === asset.code && b.asset_issuer === asset.issuer);
  const trust: xdr.Operation[] = [];
  // The network rejects a signature that no operation needs.
  const trusting = new Set<typeof lender>();
  const payments: xdr.Operation[] = [];
  for (const { key, assets } of needs) {
    for (const asset of assets) {
      const held = await line(key.publicKey(), asset);
      if (!held) {
        trust.push(Operation.changeTrust({ asset, source: key.publicKey() }));
        trusting.add(key);
      }
      if (asset !== cetes && Number(held?.balance ?? 0) < (asset === demo.tUSDC ? 10 : 5)) {
        payments.push(Operation.payment({
          asset, amount: "10", destination: key.publicKey(), source: d.publicKeys.issuer,
        }));
      }
    }
  }
  if (trust.length) await c.classic("trust demo assets", admin, trust, [...trusting]);
  if (payments.length) await c.classic("issue mock tUSTRY and tUSDC", admin, payments, [loadKeys(false).issuer]);

  const supplied = await Promise.all(sides.map(side => readPositions(adminId, pools[side]!, lender.publicKey())));
  const missing = sides.filter((_, i) => !Object.keys(supplied[i].supply).length);
  const short = lenderDeposit * BigInt(missing.length) - units((await line(lender.publicKey(), cetes))!.balance);
  if (short > 0n) {
    await c.classic("lender buys CETES with XLM", lender, [Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(), sendMax: "5000", destination: lender.publicKey(), destAsset: cetes, destAmount: amount(short),
    })]);
  }
  for (const side of missing) {
    await c.call(`lender supplies CETES ${side}`, lender, pools[side]!, "submit",
      ...submitArgs(lender.publicKey(), [{ type: "supply", asset: blend.borrowable, amount: lenderDeposit }]));
  }

  if (blend.pending && blend.pools) (blend.earlierPools ??= []).push(blend.pools);
  blend.pools = { guard: pools.guard!, naive: pools.naive! };
  delete blend.pending;
  save();
  console.log("deployments/testnet.json blend", blend);
}
