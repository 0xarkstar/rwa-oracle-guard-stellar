// Runs the checks of .agents/checks.json for one toolchain: node or contracts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const group = process.argv[2];
if (group !== "node" && group !== "contracts") throw new Error("Usage: run-checks.mjs node|contracts");
const { checks } = JSON.parse(readFileSync(new URL("../.agents/checks.json", import.meta.url), "utf8"));
for (const { name, argv: [command, ...args], timeout_ms } of checks) {
  if (name.startsWith("contracts-") !== (group === "contracts")) continue;
  console.log(`::group::${name}`);
  const { status } = spawnSync(command, args, { stdio: "inherit", timeout: timeout_ms });
  console.log("::endgroup::");
  console.log(name, status === 0 ? "passed" : "failed");
  if (status !== 0) process.exitCode = 1;
}
