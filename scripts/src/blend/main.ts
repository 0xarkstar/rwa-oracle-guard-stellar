import { parseArgs } from "node:util";
import { steps } from "./plan.js";

const usage = "Usage: npm --prefix scripts run blend -- <setup [--fresh] | attack> [--dry-run]";

async function main() {
  const { positionals: [command, ...rest], values } = parseArgs({ allowPositionals: true, options: {
    "dry-run": { type: "boolean" }, fresh: { type: "boolean" },
  } });
  if ((command !== "setup" && command !== "attack") || rest.length || (values.fresh && command !== "setup")) {
    throw new Error(usage);
  }
  if (values["dry-run"]) {
    steps[command].forEach((step, i) => console.log(`${i + 1}. ${step}`));
    return;
  }
  if (command === "setup") await (await import("./setup.js")).setup(!!values.fresh);
  else await (await import("./attack.js")).attack();
}

await main().catch(error => {
  console.error("Blend run failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
