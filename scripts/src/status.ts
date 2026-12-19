import { parseArgs } from "node:util";
import { Address, xdr } from "@stellar/stellar-sdk";
import { assetConfigs, assetScVal, decodeReasons } from "./deploy/guardConfig.js";
import { decimal, loadDeployment, token, type Deployment } from "./deploy/plan.js";
import { read } from "./deploy/rpc.js";

async function consumerStatus({ consumers, publicKeys }: Deployment) {
  if (!consumers?.perpLite || !consumers.optionLite || !consumers.perpMarkets || !consumers.optionSeries) return;
  const { perpLite, optionLite, perpMarkets, optionSeries } = consumers;
  const source = publicKeys.agent;
  // The contract exposes one position per (market, user), with no global count.
  const users = [...new Set(Object.values(publicKeys))].map(key => Address.fromString(key).toScVal());
  const perp: Record<string, object> = {};
  const options: Record<string, object> = {};
  for (const side of ["guard", "naive"] as const) {
    const id = xdr.ScVal.scvU64(BigInt(perpMarkets[side]));
    const market = await read(source, perpLite, "market", id);
    const positions = await Promise.all(users.map(user => read(source, perpLite, "position", id, user)));
    perp[side] = {
      id: perpMarkets[side], vault: decimal(market.vault, token),
      openPositions: positions.filter(position => position != null).length,
    };
    const series = await read(source, optionLite, "series", xdr.ScVal.scvU64(BigInt(optionSeries[side])));
    options[side] = { id: optionSeries[side], status: series.status[0] };
  }
  return { perp, positionScope: "deployment publicKeys", options };
}

async function main() {
  const { values } = parseArgs({ options: { json: { type: "boolean" } } });
  const d = loadDeployment();
  const { contracts, markets } = d;
  if (!contracts || !markets) throw new Error("Run testnet deploy first");
  const source = d.publicKeys.agent;
  const assets: Record<string, object> = {};
  const open: Record<string, number> = {};
  for (const [name, { asset }] of Object.entries(assetConfigs(d, contracts))) {
    const arg = assetScVal(asset);
    const r = await read(source, contracts.guard, "status", arg);
    open[name] = await read(source, contracts.challenge, "open_count", arg);
    assets[name] = {
      state: r.state[0], reasons: decodeReasons(r.reasons), price: decimal(r.price),
      nav: r.nav_usd == null ? null : decimal(r.nav_usd), median: r.median == null ? null : decimal(r.median),
      fresh: r.sources_fresh, total: r.sources_total, timestamp: Number(r.timestamp),
    };
  }
  const pool = decimal(await read(source, contracts.challenge, "pool"), token);
  const states: Record<string, object> = {};
  for (const name of ["guard", "naive"] as const) {
    const id = markets[name];
    const market = await read(source, contracts.predictionMarket, "market", xdr.ScVal.scvU64(BigInt(id)));
    states[name] = { id, state: market.status[0], question: market.spec.question };
  }
  const consumers = await consumerStatus(d);
  if (values.json) {
    console.log(JSON.stringify({ assets, challenge: { pool, open }, markets: states, consumers }, null, 2));
  } else {
    for (const [name, report] of Object.entries(assets)) console.log(name, report);
    console.log("Challenge pool (tUSDC)", pool, "open", open);
    console.log("Markets", states);
    if (consumers) {
      console.log("Perp (open positions for deployment publicKeys, vault in tUSDC)", consumers.perp);
      console.log("Option series", consumers.options);
    }
  }
}

await main().catch(error => {
  console.error("Status failed:", error.message);
  process.exitCode = 1;
});
