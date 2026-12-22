import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contract } from "@stellar/stellar-sdk";
import { modules } from "./plan.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
export const buildArgs = [
  "contract", "build", "--manifest-path", "contracts/Cargo.toml", "--locked",
  "--out-dir", "contracts/target/stellar",
];

function build() {
  let version;
  try {
    version = execFileSync("stellar", ["--version"], { encoding: "utf8" });
  } catch {
    throw new Error("Stellar CLI 30.1.0 required. Install it or supply --wasm-dir with finalized Wasm files");
  }
  if (!/^stellar(?:-cli)? 30\.1\.0\b/.test(version)) throw new Error("Expected Stellar CLI 30.1.0");
  execFileSync("stellar", buildArgs, { cwd: root, stdio: "inherit" });
  return join(root, "contracts/target/stellar");
}

export function wasmLoader(path?: string) {
  const dir = path ? resolve(process.env.INIT_CWD ?? process.cwd(), path) : build();
  return (name: string) => {
    const wasm = readFileSync(join(dir, name + ".wasm"));
    return { wasm, hash: createHash("sha256").update(wasm).digest(), spec: contract.Spec.fromWasm(wasm) };
  };
}

export function loadWasm(path?: string) {
  const load = wasmLoader(path);
  return {
    guard: load(modules.guard), challenge: load(modules.challenge),
    prediction_market: load(modules.predictionMarket), mocks: load(modules.sdexFeed),
    perp_lite: load(modules.perpLite), option_lite: load(modules.optionLite),
  };
}

export function supportsDeviation(spec: contract.Spec) {
  return spec.entries.some(e => e.type === "scSpecEntryUdtUnionV0" &&
    e.value.name.toString().split("::").at(-1) === "Condition" &&
    e.value.cases.some(c => c.value.name.toString() === "NavDeviationAbove"));
}
