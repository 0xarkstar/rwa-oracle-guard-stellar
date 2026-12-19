import { parseArgs } from "node:util";
import { xdr } from "@stellar/stellar-sdk";
import { assetConfigs, assetScVal, decodeReasons } from "./deploy/guardConfig.js";
import { decimal, loadDeployment, token } from "./deploy/plan.js";
import { read } from "./deploy/rpc.js";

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
  if (values.json) {
    console.log(JSON.stringify({ assets, challenge: { pool, open }, markets: states }, null, 2));
  } else {
    for (const [name, report] of Object.entries(assets)) console.log(name, report);
    console.log("Challenge pool (tUSDC)", pool, "open", open);
    console.log("Markets", states);
  }
}

await main().catch(error => {
  console.error("Status failed:", error.message);
  process.exitCode = 1;
});
