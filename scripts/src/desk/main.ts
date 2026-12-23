import { parseArgs } from "node:util";
import { parsePrice } from "../playground/attack.js";
import { comparing, type Comparing } from "./config.js";
import { deploy } from "./deploy.js";
import { run, targets, type Target } from "./run.js";

const usage = "Usage: npm --prefix scripts run desk -- <deploy [--fresh] [--wasm-dir <dir>] [--mirror-writer <G...>] " +
  "[--market-mirror <C...>] [--value-mirror <C...>] [--comparing guard|collateral_price] | run <price in USD> [Market|Value|Both]>";

async function main() {
  const { positionals: [command, price, target, ...rest], values } = parseArgs({ allowPositionals: true, options: {
    fresh: { type: "boolean" }, "wasm-dir": { type: "string" }, "market-mirror": { type: "string" }, "value-mirror": { type: "string" },
    "mirror-writer": { type: "string" }, comparing: { type: "string" },
  } });
  const oracle = (values.comparing ?? "collateral_price") as Comparing;
  if (command === "deploy" && price === undefined && comparing.includes(oracle)) {
    return deploy({ fresh: !!values.fresh, wasmDir: values["wasm-dir"],
      marketMirror: values["market-mirror"], valueMirror: values["value-mirror"], mirrorWriter: values["mirror-writer"], comparing: oracle });
  }
  if (command === "run" && !rest.length && !Object.keys(values).length &&
    (target === undefined || targets.includes(target as Target))) {
    return run(parsePrice(price), target ? [target as Target] : targets);
  }
  throw new Error(usage);
}

await main().catch(error => {
  console.error("Desk failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
