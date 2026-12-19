import { readFileSync } from "node:fs";
import { Asset, Horizon, NotFoundError } from "@stellar/stellar-sdk";
import { getMarketSnapshot, getPoolSnapshot } from "./market.js";
import { deploymentFile, type deployment } from "./testnet.js";

async function main() {
  const config: ReturnType<typeof deployment> = JSON.parse(readFileSync(deploymentFile, "utf8"));
  const horizon = new Horizon.Server(config.horizonUrl);
  const { tUSTRY, tUSDC } = config.assets;
  const now = Math.floor(Date.now() / 1000);
  const market = await getMarketSnapshot(horizon, new Asset(tUSTRY.code, tUSTRY.issuer),
    new Asset(tUSDC.code, tUSDC.issuer), 86400, now).catch(error => {
    if (config.status === "prepared" && error instanceof NotFoundError) {
      return { status: "unissued", ts: now };
    }
    throw error;
  });
  const pool = await getPoolSnapshot(horizon, new Asset("CETES", config.etherfuseSandbox.issuer),
    Asset.native(), 86400, now);
  if (pool.poolId !== config.etherfuseSandbox.cetesXlmPoolId) {
    throw new Error("Unexpected CETES/XLM pool ID");
  }
  console.log(JSON.stringify({
    "tUSTRY/tUSDC": { counter: "tUSDC", ...market },
    "CETES/XLM": { counter: "XLM", ...pool },
  }, null, 2));
}

main().catch(error => {
  console.error("Snapshot failed:", error.message);
  process.exitCode = 1;
});
