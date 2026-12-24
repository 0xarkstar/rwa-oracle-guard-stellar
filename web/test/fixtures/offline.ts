import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Networks } from "@stellar/stellar-sdk";
import { World, type Moment, type Recorded } from "../../src/pooltest/chain";

// The code that YieldBlox's pool and oracle ran in February, by its hash on the ledger. The oracle's file was read from the
// main network. Its published source is https://github.com/blend-capital/oracle-aggregator (MIT).
const files = ["../../../contracts/collateral_price/testdata/blend_pool_v2.wasm", "./yieldblox_oracle.wasm"];
const codes = files.map(file => {
  const bytes = readFileSync(new URL(file, import.meta.url));
  return { id: createHash("sha256").update(bytes).digest("hex"), module: new WebAssembly.Module(bytes) };
});

// A world whose server never answers, so a test cannot depend on the network.
export function offline(passphrase: string = Networks.PUBLIC) {
  const no = () => Promise.reject(new Error("offline"));
  const world = new World({ getLedgerEntries: no, getLatestLedger: no, simulateTransaction: no }, passphrase);
  for (const { id, module } of codes) world.addCode(id, module);
  return world;
}

// What a run read from the network, saved by test/pooltest.live.test.ts.
export type Saved = Recorded & { at: Moment; pool: string; code: Record<string, string> };
export function recorded(name: "ten-tokens" | "circuit-breaker" | "comparing-pool") {
  const saved = JSON.parse(gunzipSync(readFileSync(new URL(`./${name}.json.gz`, import.meta.url))).toString()) as Saved;
  const world = offline(name === "comparing-pool" ? Networks.TESTNET : Networks.PUBLIC);
  world.load(saved);
  for (const [id, code] of Object.entries(saved.code)) world.addCode(id, new WebAssembly.Module(Buffer.from(code, "base64")));
  world.now = async () => saved.at;
  return { world, pool: saved.pool };
}
