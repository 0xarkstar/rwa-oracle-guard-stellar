import { parseArgs } from "node:util";
import { steps } from "./plan.js";

const usage = "Usage: npm --prefix scripts run blend -- <setup [--fresh] | attack | nav-setup [--fresh] | nav-attack | nav-restore> [--dry-run]";

async function main() {
  const { positionals: [command, ...rest], values } = parseArgs({ allowPositionals: true, options: {
    "dry-run": { type: "boolean" }, fresh: { type: "boolean" },
  } });
  if (!command || !Object.hasOwn(steps, command) || rest.length || (values.fresh && !command.endsWith("setup"))) {
    throw new Error(usage);
  }
  if (values["dry-run"]) {
    steps[command as keyof typeof steps].forEach((step, i) => console.log(`${i + 1}. ${step}`));
    return;
  }
  if (command === "setup") await (await import("./setup.js")).setup(!!values.fresh);
  else if (command === "nav-setup") await (await import("./navSetup.js")).navSetup(!!values.fresh);
  else if (command === "nav-attack") await (await import("./navAttack.js")).navAttack();
  else if (command === "nav-restore") await (await import("./navRestore.js")).navRestore();
  else await (await import("./attack.js")).attack();
}

await main().catch(error => {
  console.error("Blend run failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
