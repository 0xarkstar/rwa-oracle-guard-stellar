import { Address, Asset, Contract, Horizon, Operation, xdr } from "@stellar/stellar-sdk";
import { address, i128, u32 } from "../attack/testnet.js";
import type { Transaction } from "../attack/record.js";
import { loadDeployment } from "../deploy/plan.js";
import { codeHash, read, server } from "../deploy/rpc.js";
import { demoAssets, fundedAccount, loadBlendKeys, loadKeys, network } from "../testnet.js";
import {
  balance, bytes, client, customContractId, deployOnce, published, readPositions, saveDeployment, sha256, sides, str, struct,
  submitArgs, vec, type BlendDeployment, type WithBlend,
} from "./chain.js";
import { amount, units } from "./market.js";
import { backstopThreshold } from "./math.js";
import { backstop, lenderDeposit, poolSettings, reserveSettings } from "./plan.js";

const note = "Blend v2 contracts deployed by us from the Wasm hashes Blend published on testnet, " +
  "with a mock backstop token (tBLND, tBUSD). blendAdmin owns both pools.";

function reserveArg(r: typeof reserveSettings.collateral) {
  const { supply_cap, enabled, ...numbers } = r;
  return struct({
    ...Object.fromEntries(Object.entries(numbers).map(([key, value]) => [key, u32(value)])),
    supply_cap: i128(supply_cap), enabled: xdr.ScVal.scvBool(enabled),
  });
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
  const { tBLND, tBUSD } = blend.tokens;
  const query = (id: string, method: string, ...args: xdr.ScVal[]) => read(adminId, id, method, ...args);

  // Our stand-in for Blend's BLND/USDC LP token. blendAdmin issues both sides, so it needs no balance.
  for (const asset of Object.values(mocks)) {
    const sac = new Contract(asset.contractId(network.networkPassphrase));
    if (!(await server.getLedgerEntries(sac.getFootprint())).entries.length) {
      await c.send("deploy SAC " + asset.code, admin, Operation.createStellarAssetContract({ asset }));
    }
  }
  const deploy = (label: string, saved: string | undefined, store: (id: string) => void,
    id: string, method: string, ...args: xdr.ScVal[]) => deployOnce(saved, {
    predict: async () => {
      const result = await c.attempt(adminId, id, method, ...args);
      if (!result.ok) throw new Error(`${label}: ${result.error}`);
      return result.value as string;
    },
    exists: async address => !!await codeHash(address),
    save: address => { store(address); save(); },
    deploy: async () => await c.call(label, admin, id, method, ...args) as string,
  });
  const comet = await deploy("Comet factory new_c_pool", blend.comet, id => { blend.comet = id; },
    published.cometFactory.id, "new_c_pool",
    bytes(sha256("rwa-oracle-guard comet")), address(adminId), vec([address(tBLND), address(tBUSD)]),
    vec(backstop.weights.map(i128)), vec(backstop.balances.map(i128)), i128(backstop.fee));

  // The factory and the backstop name each other, so both addresses are fixed first.
  const salts = { poolFactory: sha256("rwa-oracle-guard pool factory"), backstop: sha256("rwa-oracle-guard backstop") };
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

  if (fresh || !blend.pools) blend.pending ??= { salt: String(Date.now()), pools: {} };
  const pools = blend.pending?.pools ?? blend.pools!;
  for (const side of sides) {
    // Finished pairs have no pending salt and are never deployed again.
    const pool = !blend.pending ? pools[side]! : await deploy(`pool factory deploy ${side}`,
      pools[side], id => { pools[side] = id; }, factoryId, "deploy",
      address(adminId), str(poolSettings.name), bytes(sha256(`${blend.pending.salt} ${side}`)),
      address(side === "guard" ? d.contracts.guard : d.contracts.sdexFeed),
      u32(poolSettings.bstop_rate), u32(poolSettings.max_positions), i128(poolSettings.min_collateral));
    if (await codeHash(pool) !== published.lendingPoolV2.hash || !await query(factoryId, "is_pool", address(pool))) {
      throw new Error(`${side} pool does not run Blend's published pool code`);
    }
    const listed = await query(pool, "get_reserve_list") as string[];
    for (const kind of ["collateral", "borrowable"] as const) {
      if (listed.includes(blend[kind])) continue;
      await c.call(`queue ${kind} reserve ${side}`, admin, pool, "queue_set_reserve",
        address(blend[kind]), reserveArg(reserveSettings[kind]));
      await c.call(`set ${kind} reserve ${side}`, admin, pool, "set_reserve", address(blend[kind]));
    }
    let backing = await query(backstopId, "pool_data", address(pool)) as { tokens: bigint; blnd: bigint; usdc: bigint };
    if (!backing.tokens) {
      if (await balance(adminId, comet, adminId) < backstop.lpPerPool) {
        await c.call(`mint backstop LP ${side}`, admin, comet, "join_pool", i128(backstop.lpPerPool),
          vec(backstop.balances.map(i128)), address(adminId));
      }
      await c.call(`backstop deposit ${side}`, admin, backstopId, "deposit",
        address(adminId), address(pool), i128(backstop.lpPerPool));
      backing = await query(backstopId, "pool_data", address(pool)) as typeof backing;
    }
    if (backstopThreshold(backing) < 10_000_000n) throw new Error(`${side} pool backstop is below Blend's threshold`);
    if ((await query(pool, "get_config") as { status: number }).status !== 0) {
      await c.call(`set_status Active ${side}`, admin, pool, "set_status", u32(0));
    }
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
