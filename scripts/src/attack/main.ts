import { parseArgs } from "node:util";
import { plan, scenarios, type Scenario } from "./plan.js";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { "dry-run": { type: "boolean" } } });
  const dryRun = !!values["dry-run"];
  if (dryRun) {
    const chosen = positionals.length ? scenarios.filter(s => positionals.includes(s)) : scenarios;
    if (positionals.some(p => !scenarios.includes(p as Scenario)) || positionals.length > 1) {
      console.error("Usage: npm --prefix scripts run attack -- [<scenario>] [--dry-run]");
      process.exitCode = 1;
      return;
    }
    for (const scenario of chosen) {
      console.log(`Offline Stellar testnet plan for ${scenario}`);
      plan(scenario).forEach((step, i) => console.log(`${i + 1}. ${step}`));
    }
    return;
  }
  const scenario = scenarios.find(s => s === positionals[0]);
  if (!scenario || positionals.length !== 1) {
    console.error("Usage: npm --prefix scripts run attack -- <" + scenarios.join("|") + "> [--dry-run]");
    process.exitCode = 1;
    return;
  }
  const { replay } = await import("./replay.js");
  await replay(scenario);
}

await main().catch(error => {
  console.error("Replay failed:", error instanceof Error ? error.message : error);
  console.error("Check the last step, testnet deployment, local role keys and agent journal.");
  process.exitCode = 1;
});
