import { parseArgs } from "node:util";
import { attack, parsePrice } from "./attack.js";
import { deploy } from "./deploy.js";

const usage = "Usage: npm --prefix scripts run playground -- <deploy [--replace] [--wasm-dir <dir>] | attack <price in USD>>";

async function main() {
  const { positionals: [command, price, ...rest], values } = parseArgs({ allowPositionals: true, options: {
    replace: { type: "boolean" }, "wasm-dir": { type: "string" },
  } });
  const options = Object.keys(values).length;
  if (command === "deploy" && price === undefined) {
    return deploy({ replace: !!values.replace, wasmDir: values["wasm-dir"] });
  }
  if (command === "attack" && !rest.length && !options) return attack(parsePrice(price));
  throw new Error(usage);
}

await main().catch(error => {
  console.error("Playground failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
