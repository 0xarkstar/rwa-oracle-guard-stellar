import { renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Address, Contract, Horizon, Operation, xdr } from "@stellar/stellar-sdk";
import { getMarketSnapshot } from "./market.js";
import { demoAssets, deployment, deploymentFile, loadKeys, network } from "./testnet.js";
import { assetConfigs, assetScVal, guardConstructorArgs } from "./deploy/guardConfig.js";
import {
  cetesNav, challengeConfig, decimal, deploymentAction, instances, loadDeployment, marketSeed,
  marketSpecs, modules, scale, token, type Contracts, type Deployment, type Instance, type Markets,
} from "./deploy/plan.js";
import { codeHash, read, server, writer } from "./deploy/rpc.js";
import { buildArgs, loadWasm, supportsDeviation } from "./deploy/wasm.js";

function save(d: Deployment) {
  const temp = new URL(`testnet-${process.pid}.tmp`, deploymentFile);
  writeFileSync(temp, JSON.stringify(d, null, 2) + "\n");
  renameSync(temp, deploymentFile);
}

function matchingKeys(d: Deployment) {
  let keys;
  try {
    keys = loadKeys(false);
  } catch {
    throw new Error("Cannot load testnet role keys including admin. Run bootstrap first");
  }
  const local = deployment(keys, "deployed");
  if (Object.entries(local.publicKeys).some(([role, id]) => d.publicKeys[role] !== id) ||
      d.assets.tUSTRY.sacId !== local.assets.tUSTRY.sacId || d.assets.tUSDC.sacId !== local.assets.tUSDC.sacId) {
    throw new Error("Role keys or SAC IDs differ from deployments/testnet.json. Run bootstrap first");
  }
  return keys;
}

async function initialNav(d: Deployment) {
  const { redStone, reflectorFx } = d.externalOracles;
  const source = d.publicKeys.agent;
  const [usd, fx, decimals] = await Promise.all([
    read(source, redStone.contractId, "read_price_data_for_feed", xdr.ScVal.scvString("CETES")),
    read(source, reflectorFx.contractId, "lastprice", assetScVal({ tag: "Other", values: ["MXN"] })),
    read(source, reflectorFx.contractId, "decimals"),
  ]);
  if (!usd || !fx) throw new Error("Missing RedStone CETES or Reflector MXN quote");
  const nav = cetesNav(usd.price, fx.price, decimals);
  console.log("Mock CETES NAV (MXN)", decimal(nav));
  return nav;
}

async function main() {
  const { values } = parseArgs({ options: {
    "dry-run": { type: "boolean" }, force: { type: "boolean" }, "wasm-dir": { type: "string" },
  } });
  const dir = values["wasm-dir"];
  const force = !!values.force;
  if (values["dry-run"]) {
    const deviation = dir && supportsDeviation(loadWasm(dir).prediction_market.spec);
    console.log("Offline plan for Stellar testnet");
    console.log(dir ? "Use prebuilt Wasm" : "stellar " + buildArgs.join(" ") + " (CLI 30.1.0)");
    console.log(force ? "Replace all contracts" : "Reuse recorded IDs after on-chain Wasm hash checks");
    console.log("Upload and deploy missing instances as admin:", instances.join(", "));
    console.log("Init challenge with tUSDC. Set tUSTRY, CETES and XLM assets. Finalize setup if exported.");
    console.log("Seed SDEX mid on both mocks, Horizon snapshot, tUSTRY NAV 1.0000 and CETES NAV from RedStone / MXN.");
    console.log("Fund 50 tUSDC and refresh all assets. Create Guard and Sep40Only markets (~3h).");
    console.log(deviation ? "Guard NavDeviationAbove 100 bps" : "Guard PriceAbove 1.01 if NavDeviationAbove is unavailable");
    console.log("Record contracts and markets in deployments/testnet.json");
    return;
  }
  const d = loadDeployment();
  const wasm = loadWasm(dir);
  const keys = matchingKeys(d);
  const { admin, agent, distributor } = d.publicKeys;
  const pending: NonNullable<Deployment["pending"]> = force ? { contracts: {}, completed: [] }
    : d.pending ?? { contracts: d.contracts ?? {}, completed: [] };
  const ids = pending.contracts;
  const missing: Instance[] = [];
  for (const name of instances) {
    const id = ids[name];
    const hash = id ? await codeHash(id) : undefined;
    if (deploymentAction(force, id, hash, wasm[modules[name]].hash.toString("hex")) === "deploy") {
      missing.push(name);
    }
  }
  if (!force && !d.pending && d.contracts && d.markets && !missing.length) {
    console.log("Reusing verified contracts and markets", d.contracts, d.markets);
    return;
  }
  d.pending = pending;
  const write = writer(pending, () => save(d));
  const done = (step: string) => pending.completed.includes(step);
  for (const name of missing) {
    const module = modules[name];
    const { hash, spec, wasm: bytes } = wasm[module];
    const constructorArgs = name === "guard" ? guardConstructorArgs(spec, admin, agent)
      : module === "mocks" ? [] : spec.funcArgsToScVals("__constructor", { admin });
    const upload = "upload " + module;
    if (!done(upload)) {
      await write(keys.admin, Operation.uploadContractWasm({ wasm: bytes }), upload);
      pending.completed.push(upload);
      save(d);
    }
    const id = await write(keys.admin, Operation.createCustomContract({
      address: Address.fromString(admin), wasmHash: hash, constructorArgs,
    }), "deploy " + name);
    ids[name] = new Contract(id).contractId();
    save(d);
  }

  const contracts = ids as Contracts;
  const configs = assetConfigs(d, contracts);
  const collateral = d.assets.tUSDC.sacId;
  const now = async () => Number((await server.getLatestLedger()).closeTime);
  async function call(name: Instance, method: string, args: object, role: keyof typeof keys = "admin",
    step = name + "." + method) {
    if (done(step)) return;
    const params = wasm[modules[name]].spec.funcArgsToScVals(method, args);
    await write(keys[role], new Contract(contracts[name]).call(method, ...params), step);
    pending.completed.push(step);
    save(d);
  }
  await call("challenge", "init", { config: challengeConfig(contracts.guard, collateral, admin) });
  for (const [name, args] of Object.entries(configs)) {
    await call("guard", "set_asset", args, "admin", "configure " + name);
  }
  if (wasm.guard.spec.funcs().some(f => f.name.toString() === "finalize_setup")) {
    await call("guard", "finalize_setup", {});
  }

  const { asset } = configs.tUSTRY;
  if (!done("guard.post_snapshot")) {
    const { tUSTRY, tUSDC } = demoAssets(d.publicKeys.issuer);
    const book = await getMarketSnapshot(new Horizon.Server(network.horizonUrl), tUSTRY, tUSDC, 86400, await now());
    const { mid, snapshot } = marketSeed(book);
    const feed = { asset, data: { price: mid, timestamp: snapshot.ts }, decimals: 14 };
    await call("sdexFeed", "set_sep", feed);
    await call("secondaryFeed", "set_sep", feed);
    await call("guard", "post_snapshot", { asset, snapshot }, "attester");
  }
  await call("guard", "publish_nav", { asset, nav: scale, ts: await now() }, "navPublisher", "NAV tUSTRY");
  if (!done("NAV CETES")) {
    const nav = await initialNav(d);
    await call("guard", "publish_nav", {
      asset: configs.CETES.asset, nav, ts: await now(),
    }, "navPublisher", "NAV CETES");
  }
  await call("challenge", "fund", { from: distributor, amount: 50n * token }, "distributor");
  for (const [name, { asset }] of Object.entries(configs)) {
    await call("guard", "refresh", { asset }, "agent", "refresh " + name);
  }

  const expiry = pending.markets?.expiryTs ?? Math.ceil(((await now()) + 10800) / 300) * 300;
  const deviation = supportsDeviation(wasm.prediction_market.spec);
  if (!deviation) console.warn("NavDeviationAbove unavailable. Using Guard PriceAbove USD 1.01 (fixed threshold).");
  const specs = marketSpecs(contracts, asset, collateral, expiry, deviation);
  pending.markets ??= { expiryTs: expiry, closeTs: Number(specs.guard.close_ts) };
  const markets = pending.markets;
  for (const name of ["guard", "naive"] as const) {
    if (markets[name]) continue;
    const spec = specs[name];
    const args = wasm.prediction_market.spec.funcArgsToScVals("create_market", { creator: admin, spec });
    const op = new Contract(contracts.predictionMarket).call("create_market", ...args);
    const id = await write(keys.admin, op, "create " + name);
    if (typeof id !== "bigint") throw new Error("Missing market ID");
    markets[name] = id.toString();
    save(d);
  }
  d.contracts = contracts;
  d.markets = markets as Markets;
  delete d.pending;
  save(d);
  console.log("deployments/testnet.json", contracts, markets);
}

main().catch(error => {
  console.error("Deployment failed:", error.message);
  process.exitCode = 1;
});
