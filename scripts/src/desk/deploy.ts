import { Address, Asset, Contract, Horizon, type Keypair, Operation, xdr } from "@stellar/stellar-sdk";
import { address, i128, priceArg, variant } from "../attack/testnet.js";
import { balance, client, customContractId, published, readPositions, sha256, submitArgs } from "../blend/chain.js";
import { guardConfig, stellarAsset } from "../blend/navGuard.js";
import { prepareInstance, preparePool } from "../blend/setup.js";
import { assetScVal } from "../deploy/guardConfig.js";
import { loadDeployment } from "../deploy/plan.js";
import { codeHash, read, server } from "../deploy/rpc.js";
import { wasmLoader } from "../deploy/wasm.js";
import { fundedAccount, network } from "../testnet.js";
import { amounts, guardConfigs, lowerPriceArgs, plan, type Comparing } from "./config.js";
import { mainnetPrice } from "./mainnet.js";
import { deskAdmin, place, pools, readDesk, saveDesk, type DeskDeployment, type PoolName } from "./state.js";

const ustry = assetScVal({ tag: "Other", values: ["USTRY"] });
type Options = { fresh: boolean; wasmDir?: string; marketMirror?: string; valueMirror?: string; mirrorWriter?: string; comparing: Comparing };

// Every address follows from the account and the saved salt, so a stopped run finds what it already created.
function start(admin: string, { marketMirror, valueMirror, mirrorWriter, comparing }: Options): DeskDeployment {
  const salt = String(Date.now());
  const id = (name: string) => customContractId(admin, sha256(`${salt} ${name}`));
  const sac = (code: string) => new Asset(code, admin).contractId(network.networkPassphrase);
  const tokens = { dUSTRY: sac("dUSTRY"), dUSD: sac("dUSD") };
  return {
    note: "Demo tokens, feeds, guards and Blend pools of our own that only the desk contract uses. " +
      "The admin account issues both tokens, owns the pools and supplies their dUSD.",
    ...place, salt, admin, complete: false, desk: id("desk"), tokens,
    mirrors: {
      market: marketMirror ?? id("market mirror"), value: valueMirror ?? id("value mirror"),
      ...marketMirror && valueMirror ? {} : { writer: mirrorWriter ?? admin },
    },
    feeds: { feedA: id("feed A"), feedB: id("feed B"), valueFeed: id("value feed") },
    guards: { market: id("market guard"), both: id("both guard") }, comparing,
    bothOracle: id(comparing === "guard" ? "both guard" : comparing), pools: {},
    blend: {
      note: "Blend v2 contracts deployed by us from the Wasm hashes Blend published on testnet, with a mock backstop token.",
      publicKeys: { admin }, tokens: { tBLND: sac("tBLND"), tBUSD: sac("tBUSD") },
      collateral: tokens.dUSTRY, borrowable: tokens.dUSD, setup: [],
    },
    setup: [],
  };
}

// For mirrors that the desk's own account writes: what the keeper does for the public ones.
export async function copyMainnet({ mirrors }: DeskDeployment, c: ReturnType<typeof client>, key: Keypair) {
  if (mirrors.writer !== key.publicKey()) return;
  for (const side of ["market", "value"] as const) {
    const reading = await mainnetPrice(side).catch((error: Error) => {
      console.log(`The ${side} mirror stays as it is. ${error.message}`);
    });
    if (!reading) continue;
    const { price, timestamp } = reading;
    const last = await read(key.publicKey(), mirrors[side], "lastprice", ustry) as { timestamp: bigint } | null;
    if (last && last.timestamp >= timestamp) continue;
    await c.call(`copy the mainnet ${side} price`, key, mirrors[side], "set", priceArg({ price, timestamp }));
  }
}

export async function deploy(options: Options) {
  const key = deskAdmin(options.fresh);
  const admin = key.publicKey();
  let d = options.fresh ? undefined : readDesk();
  if (d?.complete) throw new Error("The desk is already deployed. Use --fresh for a new one");
  if (d && d.admin !== admin) throw new Error("The desk key differs from deployments/desk-testnet.json");
  if (d && d.comparing !== options.comparing) throw new Error("The unfinished desk compares with " + d.comparing);
  if (d && (options.marketMirror ?? d.mirrors.market) + (options.valueMirror ?? d.mirrors.value) !== d.mirrors.market + d.mirrors.value) {
    throw new Error("The unfinished desk names other mirrors. Use --fresh for a new one");
  }
  if (d && options.mirrorWriter && options.mirrorWriter !== d.mirrors.writer) {
    throw new Error("The unfinished desk's mirrors have another writer. Use --fresh for a new one");
  }
  d ??= start(admin, options);
  const { desk, tokens, mirrors, feeds, guards, blend, salt } = d;
  const keeperMirrors = { market: mirrors.market, publishedValue: mirrors.value };
  const save = () => saveDesk(d);
  const c = client(d.setup, label => console.log(label), save);
  for (const [name, { id, hash }] of Object.entries(published)) {
    if (await codeHash(id) !== hash) throw new Error(`Blend's published ${name} is missing or changed on testnet`);
  }
  const load = wasmLoader(options.wasmDir);
  const wasm = Object.fromEntries(["mirror", "desk_feed", "desk", ...new Set(["guard", d.comparing])].map(name => [name, load(name)]));
  await fundedAccount(new Horizon.Server(network.horizonUrl), admin);
  save();

  for (const code of ["dUSTRY", "dUSD"] as const) {
    if (!(await server.getLedgerEntries(new Contract(tokens[code]).getFootprint())).entries.length) {
      await c.send("deploy SAC " + code, key, Operation.createStellarAssetContract({ asset: new Asset(code, admin) }));
    }
  }
  const create = async (name: string, module: string, args?: object) => {
    const { hash, spec, wasm: code } = wasm[module];
    const id = customContractId(admin, sha256(`${salt} ${name}`));
    const found = await codeHash(id);
    if (found && found !== hash.toString("hex")) throw new Error(`${name} runs other code. Use --fresh for a new desk`);
    if (found) return;
    const uploaded = await server.getLedgerEntries(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash })));
    if (!uploaded.entries.length) await c.send("upload " + module, key, Operation.uploadContractWasm({ wasm: code }));
    await c.send("deploy " + name, key, Operation.createCustomContract({
      address: Address.fromString(admin), wasmHash: hash, salt: sha256(`${salt} ${name}`),
      constructorArgs: args ? spec.funcArgsToScVals("__constructor", args) : [],
    }));
  };
  for (const side of ["market", "value"] as const) {
    if (mirrors[side] === customContractId(admin, sha256(`${salt} ${side} mirror`))) {
      await create(side + " mirror", "mirror", { writer: mirrors.writer });
    }
    if (await read(admin, mirrors[side], "decimals") !== 14) throw new Error(`The ${side} mirror does not use 14 decimals`);
  }
  await copyMainnet(d, c, key);
  for (const name of ["feed A", "feed B", "value feed"]) await create(name, "desk_feed", { owner: desk });

  const configs = guardConfigs(loadDeployment(), { desk, feedA: feeds.feedA, feedB: feeds.feedB, collateral: tokens.dUSTRY, loan: tokens.dUSD });
  const deployed = !!await codeHash(desk);
  for (const side of deployed ? [] : ["market", "both"] as const) {
    // Feed A as guardian: it can sign nothing, so nobody can halt the guard.
    await create(side + " guard", "guard", { admin, guardian: feeds.feedA, delay: 1n });
    const { spec } = wasm.guard;
    for (const [asset, config] of [
      [tokens.dUSTRY, side === "both" ? configs.withValue : configs.marketOnly], [tokens.dUSD, configs.loan],
    ] as const) {
      if (await guardConfig(guards[side], stellarAsset(asset))) continue;
      await c.call(`configure ${side} guard`, key, guards[side], "set_asset",
        ...spec.funcArgsToScVals("set_asset", { asset: { tag: "Stellar", values: [asset] }, config }));
    }
    if (!await read(admin, guards[side], "proposal", variant("Admin"))) {
      await c.call(`nominate the desk for ${side} guard`, key, guards[side], "propose_admin", address(desk));
    }
  }

  if (d.comparing !== "guard") await create(d.comparing, d.comparing, lowerPriceArgs(guards.both, tokens.dUSTRY));

  await prepareInstance({ c, admin: key, blend, save, salt });
  const oracles: Record<PoolName, string> = { market: guards.market, value: feeds.valueFeed, both: d.bothOracle };
  for (const name of pools) {
    const pool = d.pools[name] = await preparePool({ c, admin: key, blend, save, plan }, name, oracles[name], d.pools[name],
      { salt: `${salt} ${name}`, store: id => { d.pools[name] = id; } });
    if (!Object.keys((await readPositions(admin, pool, admin)).supply).length) {
      await c.call(`supply dUSD to ${name} pool`, key, pool, "submit",
        ...submitArgs(admin, [{ type: "supply", asset: tokens.dUSD, amount: amounts.liquidity }]));
    }
  }
  if (!deployed) {
    const filled = await Promise.all([mirrors.market, mirrors.value].map(id => read(admin, id, "lastprice", ustry)));
    if (!filled.every(Boolean)) {
      console.log("Has the keeper fill the mirrors, in deployments/testnet.json:", JSON.stringify({ mirror: keeperMirrors }));
      throw new Error("A mirror is still empty. Have its writer fill it, then run deploy again");
    }
    for (const [code, amount] of [["dUSTRY", 3n * amounts.collateral + amounts.stock], ["dUSD", amounts.reserve]] as const) {
      const missing = amount - await balance(admin, tokens[code], desk);
      if (missing > 0n) await c.call(`issue ${code} to the desk`, key, tokens[code], "transfer", address(admin), address(desk), i128(missing));
    }
    await create("desk", "desk", { collateral: amounts.collateral, parts: {
      market_mirror: mirrors.market, value_mirror: mirrors.value, feed_a: feeds.feedA, feed_b: feeds.feedB, value_feed: feeds.valueFeed,
      market_guard: guards.market, both_guard: guards.both, both_oracle: d.bothOracle,
      market_pool: d.pools.market, value_pool: d.pools.value, both_pool: d.pools.both, collateral: tokens.dUSTRY, loan: tokens.dUSD,
    } });
  }
  for (const id of Object.values(guards)) {
    if (!await read(admin, id, "setup_finalized")) throw new Error("Guard is not locked: " + id);
  }
  d.complete = true;
  save();
  console.log("What the keeper needs in deployments/testnet.json:", JSON.stringify({
    mirror: keeperMirrors, desk,
    ...d.comparing === "guard" ? {} : { collateralPrice: { contract: d.bothOracle, asset: tokens.dUSTRY } },
  }, null, 2));
  console.log({ ...d, setup: d.setup.length + " transactions" });
}
