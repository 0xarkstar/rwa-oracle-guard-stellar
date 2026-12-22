// Runs every test suite and writes the passing counts into docs/evidence.md.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contractCounts, fillCounts, type Count } from "./blend/readme.js";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "test-counts-"));
try {
  const counts: Count[] = [];
  const cargo = "cargo test --manifest-path contracts/Cargo.toml";
  console.log(cargo);
  const { status, stdout } = spawnSync(cargo + " 2>&1", { cwd, shell: true, encoding: "utf8", maxBuffer: 1 << 28 });
  if (status !== 0) throw new Error(cargo + " failed");
  counts.push(contractCounts(cargo, stdout));
  for (const name of ["agent", "scripts", "web", "x402"]) {
    const command = `npm --prefix ${name} test`, file = join(folder, name + ".json");
    console.log(command);
    const run = spawnSync("npm", ["--prefix", name, "test", "--", "--reporter=json", "--outputFile=" + file], { cwd, stdio: "ignore" });
    if (run.status !== 0) throw new Error(command + " failed");
    const { numPassedTests: passed, numPendingTests: skipped } = JSON.parse(readFileSync(file, "utf8"));
    counts.push({ command, text: passed + (skipped ? `, ${skipped} skipped` : "") });
  }
  const path = join(cwd, "docs/evidence.md");
  writeFileSync(path, fillCounts(readFileSync(path, "utf8"), counts));
  console.table(counts);
} catch (error) {
  console.error("Counts not changed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(folder, { recursive: true });
}
