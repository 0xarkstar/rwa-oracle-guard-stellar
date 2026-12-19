import { renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Address, Contract, Horizon, Operation, xdr } from "@stellar/stellar-sdk";
import { getMarketSnapshot } from "./market.js";
import { seedTrades } from "./setup.js";
import { demoAssets, deployment, deploymentFile, fundedAccount, loadKeys, network, newRoles } from "./testnet.js";
import { assetConfigs, assetScVal, guardConstructorArgs } from "./deploy/guardConfig.js";
import {
  cetesNav, challengeConfig, decimal, deploymentAction, instances, loadDeployment, marketSeed,
  marketSpecs, marketTimes, modules, optionSpecs, perpSpecs, scale, token, type Deployment, type Instance, type Pair,
} from "./deploy/plan.js";
import { codeHash, read, server, writer } from "./deploy/rpc.js";
import { buildArgs, loadWasm, supportsDeviation } from "./deploy/wasm.js";

function save(d: Deployment) {
  const temp = new URL(`testnet-${process.pid}.tmp`, deploymentFile);
  writeFileSync(temp, JSON.stringify(d, null, 2) + "\n");
  renameSync(temp, deploymentFile);
}

function matchingKeys(d: Deployment, upgrade: boolean) {
  let keys;
  try {
    keys = loadKeys(false, upgrade);
  } catch {
    throw new Error("Cannot load testnet role keys including admin. Run bootstrap first");
  }
  const local = deployment(keys, "deployed");
  if (Object.entries(local.publicKeys).some(([role, id]) =>
    !(upgrade && newRoles.some(r => r === role)) && d.publicKeys[role] !== id) ||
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
    markets: { type: "boolean" }, "expiry-mins": { type: "string" },
  } });
  const dir = values["wasm-dir"];
  const minutes = Number(values["expiry-mins"] ?? 180);
  marketTimes(0, minutes);
  if (values.markets && values.force) throw new Error("--markets cannot be combined with --force");
  if (values["dry-run"]) {
    const deviation = dir && supportsDeviation(loadWasm(dir).prediction_market.spec);
    console.log("Offline plan for Stellar testnet");
    console.log("Check role keys before build.");
    console.log(dir ? "Use prebuilt Wasm" : "stellar " + buildArgs.join(" ") + " (CLI 30.1.0)");
    if (values.markets) {
      console.log("Verify existing Wasm hashes. Reuse contracts, perp markets and LP vaults. Skip guard setup and seeding.");
    } else {
      console.log(values.force ? "Replace all contracts" : "Upgrade legacy deployment or reuse verified Wasm IDs.");
      console.log("Deploy as admin:", instances.filter(name => name !== "perpLite" && name !== "optionLite").join(", "));
      console.log("Deploy perp_lite and option_lite as distributor. Use tUSTRY Guard and Sep40Only (sdexFeed).");
      console.log("Guard(admin, guardian, 300s). Init challenge with tUSDC.");
      console.log("tUSTRY: navPublisher + navPublisher2 (2/2, 10 bps), attester (1/1).");
      console.log("CETES: mock MXN NAV from RedStone / Reflector FX (1/1), no snapshot.");
      console.log("XLM: Reflector CEX 900s + RedStone 7200s, min_sources 1, no NAV or snapshot.");
      console.log("finalize_setup. Renew demo trades if thin. Seed SDEX mocks and Horizon snapshot.");
      console.log("Publish both tUSTRY votes at 1 USD and CETES NAV.");
      console.log("Fund 50 tUSDC and refresh all assets.");
      console.log("Create two perp markets (10x, 9% maintenance, 0.5% liquidation fee).");
      console.log("Deposit 200 tUSDC from distributor into each LP vault.");
    }
    console.log(`Create Guard and Sep40Only markets (expiry +${minutes} min rounded up to 300s).`);
    console.log(deviation ? "Guard NavDeviationAbove 100 bps" : "Guard PriceAbove 1.01 if NavDeviationAbove is unavailable");
    console.log("Create Guard and Sep40Only option_lite calls on tUSTRY at USD 1.01 with the same expiry.");
    console.log("Distributor posts 10 tUSDC per series. Premium 0.001 tUSDC per unit.");
    console.log("Record contracts, markets and consumers in deployments/testnet.json");
    return;
  }
  const d = loadDeployment();
  const upgrade = newRoles.every(role => !d.publicKeys[role]);
  if (values.markets && (upgrade || !d.contracts || !d.consumers?.perpMarkets || !d.consumers.optionSeries ||
      (d.pending && !d.pending.marketsOnly))) {
    throw new Error("Complete the guard and consumer deployment before --markets");
  }
  const keys = matchingKeys(d, upgrade);
  const wasm = loadWasm(dir);
  const horizon = new Horizon.Server(network.horizonUrl);
  if (upgrade) {
    for (const role of newRoles) {
      d.publicKeys[role] = keys[role].publicKey();
      await fundedAccount(horizon, d.publicKeys[role]);
    }
  }
  const { admin, guardian, distributor } = d.publicKeys;
  const force = !!values.force || upgrade;
  const pending: NonNullable<Deployment["pending"]> = force ? { contracts: {}, completed: [] }
    : d.pending ?? {
      contracts: { ...d.contracts, perpLite: d.consumers?.perpLite, optionLite: d.consumers?.optionLite },
      completed: [], marketsOnly: values.markets, consumersOnly: !values.markets && !!d.contracts && !!d.markets,
    };
  const ids = pending.contracts;
  const missing: Instance[] = [];
  for (const name of instances) {
    const id = ids[name];
    const hash = id ? await codeHash(id) : undefined;
    if (deploymentAction(force, id, hash, wasm[modules[name]].hash.toString("hex")) === "deploy") {
      missing.push(name);
    }
  }
  if (pending.marketsOnly && missing.length) throw new Error("Missing contracts for --markets");
  if (pending.consumersOnly && !d.pending && !missing.length && d.consumers?.perpMarkets && d.consumers.optionSeries) {
    console.log("Reusing verified contracts and markets", d.contracts, d.markets, d.consumers);
    return;
  }
  d.pending = pending;
  const write = writer(pending, () => save(d));
  const done = (step: string) => pending.completed.includes(step);
  for (const name of missing) {
    const module = modules[name];
    const { hash, spec, wasm: bytes } = wasm[module];
    // Both consumers debit their own admin for LP or writer collateral.
    const signer = name === "perpLite" || name === "optionLite" ? keys.distributor : keys.admin;
    const constructorArgs = name === "guard" ? guardConstructorArgs(spec, admin, guardian)
      : module === "mocks" ? [] : spec.funcArgsToScVals("__constructor", { admin: signer.publicKey() });
    const upload = "upload " + module;
    if (!done(upload)) {
      await write(signer, Operation.uploadContractWasm({ wasm: bytes }), upload);
      pending.completed.push(upload);
      save(d);
    }
    const id = await write(signer, Operation.createCustomContract({
      address: Address.fromString(signer.publicKey()), wasmHash: hash, constructorArgs,
    }), "deploy " + name);
    ids[name] = new Contract(id).contractId();
    save(d);
  }

  const deployed = ids as Record<Instance, string>;
  const { perpLite, optionLite, ...contracts } = deployed;
  const configs = assetConfigs(d, contracts);
  const collateral = d.assets.tUSDC.sacId;
  const now = async () => Number((await server.getLatestLedger()).closeTime);
  async function call(name: Instance, method: string, args: object, role: keyof typeof keys = "admin",
    step = name + "." + method) {
    if (done(step)) return;
    const params = wasm[modules[name]].spec.funcArgsToScVals(method, args);
    await write(keys[role], new Contract(deployed[name]).call(method, ...params), step);
    pending.completed.push(step);
    save(d);
  }
  const { asset, config } = configs.tUSTRY;
  if (!pending.marketsOnly && !pending.consumersOnly) {
    await call("challenge", "init", { config: challengeConfig(contracts.guard, collateral, admin) });
    for (const [name, args] of Object.entries(configs)) {
      await call("guard", "set_asset", args, "admin", "configure " + name);
    }
    await call("guard", "finalize_setup", {});

    if (!done("guard.post_snapshot")) {
      const { tUSTRY, tUSDC } = demoAssets(d.publicKeys.issuer);
      const sample = async () => marketSeed(await getMarketSnapshot(horizon, tUSTRY, tUSDC, 86400, await now()));
      let seed = await sample();
      const thin = () => seed.snapshot.trades_24h < config.thresholds.min_trades_24h ||
        seed.snapshot.volume_24h_usd < config.thresholds.min_volume_24h_usd;
      const step = "renew demo trades";
      if (pending.transaction?.step === step || (thin() && !done(step) && !done("sdexFeed.set_sep"))) {
        await write(keys.trader, seedTrades(d.publicKeys.issuer, d.publicKeys.trader), step);
        pending.completed.push(step);
        save(d);
        seed = await sample();
      }
      if (thin()) throw new Error("Insufficient tUSTRY trades in Horizon. Retry once trades are indexed");
      const { mid, snapshot } = seed;
      const feed = { asset, data: { price: mid, timestamp: snapshot.ts }, decimals: 14 };
      await call("sdexFeed", "set_sep", feed);
      await call("secondaryFeed", "set_sep", feed);
      await call("guard", "post_snapshot", { asset, attester: d.publicKeys.attester, snapshot }, "attester");
    }
    for (const role of ["navPublisher", "navPublisher2"] as const) {
      await call("guard", "publish_nav", {
        asset, publisher: d.publicKeys[role], nav: scale, ts: await now(),
      }, role, "NAV tUSTRY " + role);
    }
    if (!done("NAV CETES")) {
      const nav = await initialNav(d);
      await call("guard", "publish_nav", {
        asset: configs.CETES.asset, publisher: d.publicKeys.navPublisher, nav, ts: await now(),
      }, "navPublisher", "NAV CETES");
    }
    await call("challenge", "fund", { from: distributor, amount: 50n * token }, "distributor");
    for (const [name, { asset }] of Object.entries(configs)) {
      await call("guard", "refresh", { asset }, "agent", "refresh " + name);
    }
  }

  async function createPair(name: "perpLite" | "optionLite" | "predictionMarket",
    specs: Record<keyof Pair, object>, pair: Partial<Pair>): Promise<Pair> {
    const method = name === "optionLite" ? "create_series" : "create_market";
    const prediction = name === "predictionMarket";
    for (const side of ["guard", "naive"] as const) {
      if (pair[side]) continue;
      const spec = specs[side];
      const args = wasm[modules[name]].spec.funcArgsToScVals(method,
        prediction ? { creator: admin, spec } : { admin: distributor, spec });
      const op = new Contract(deployed[name]).call(method, ...args);
      const step = prediction ? "create " + side : name + "." + method + " " + side;
      const id = await write(prediction ? keys.admin : keys.distributor, op, step);
      if (typeof id !== "bigint") throw new Error("Missing ID for " + step);
      pair[side] = id.toString();
      save(d);
    }
    return pair as Pair;
  }

  async function deployConsumers() {
    let perpMarkets = pending.marketsOnly || pending.consumersOnly ? d.consumers?.perpMarkets : undefined;
    if (!perpMarkets) {
      perpMarkets = await createPair("perpLite", perpSpecs(contracts, asset, collateral), pending.perpMarkets ??= {});
      for (const side of ["guard", "naive"] as const) {
        await call("perpLite", "deposit", {
          admin: distributor, id: BigInt(perpMarkets[side]), amount: 200n * token,
        }, "distributor", "perpLite.deposit " + side);
      }
    }

    const ledgerTime = await now();
    // Once both prediction markets exist, a restart after close can still
    // finish the calls until expiry without locking the writer's funds twice.
    let markets = pending.markets;
    const needsMarket = !pending.consumersOnly && !(markets?.guard && markets.naive);
    const needsSeries = !(pending.optionSeries?.guard && pending.optionSeries.naive);
    if (!markets || (!pending.transaction && ((needsMarket && markets.closeTs <= ledgerTime) ||
        (needsSeries && markets.expiryTs <= ledgerTime)))) {
      if (pending.optionSeries?.guard) {
        console.warn("Expired partial series. Settle and reclaim separately:", optionLite, pending.optionSeries.guard);
      }
      markets = pending.markets = marketTimes(ledgerTime, minutes);
      pending.optionSeries = {};
    }
    let nextMarkets = d.markets;
    if (!pending.consumersOnly) {
      const deviation = supportsDeviation(wasm.prediction_market.spec);
      if (!deviation) console.warn("NavDeviationAbove unavailable. Using Guard PriceAbove USD 1.01 (fixed threshold).");
      const specs = marketSpecs(contracts, asset, collateral, markets.expiryTs, deviation, markets.closeTs);
      const pair = await createPair("predictionMarket", specs, markets);
      nextMarkets = { ...markets, ...pair };
    }
    const specs = optionSpecs(contracts, asset, collateral, markets.expiryTs);
    const series = await createPair("optionLite", specs, pending.optionSeries ??= {});
    d.markets = nextMarkets;
    d.consumers = { perpLite, optionLite, perpMarkets, optionSeries: { ...series, expiryTs: markets.expiryTs } };
  }

  await deployConsumers();
  d.contracts = contracts;
  delete d.pending;
  save(d);
  console.log("deployments/testnet.json", contracts, d.markets, d.consumers);
}

await main().catch(error => {
  console.error("Deployment failed:", error.message);
  process.exitCode = 1;
});
