// Look up the ledger and close time on Horizon of every transaction in runs/ and of the Blend pool setups.
// RPC keeps about a week of ledgers, so the page cannot read these itself.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const out = new URL("web/src/data/tx-times.json", root);
const json = url => JSON.parse(readFileSync(url, "utf8"));
const { horizonUrl, blend, blendNav } = json(new URL("deployments/testnet.json", root));
const known = existsSync(out) ? json(out) : {};

const runs = new URL("runs/", root);
const hashes = new Set(readdirSync(runs).filter(name => name.endsWith(".json")).sort()
  .flatMap(name => json(new URL(name, runs)).transactions.map(({ hash }) => hash)));
for (const { hash } of [...blend?.setup ?? [], ...blendNav?.setup ?? []]) hashes.add(hash);

const times = {};
for (const hash of hashes) {
  const time = known[hash] ?? await lookup(hash);
  if (time) times[hash] = time;
  else console.warn(`Horizon does not know ${hash}. It is left out`);
}
writeFileSync(out, JSON.stringify(times, null, 1) + "\n");
console.log(`${Object.keys(times).length} transactions`);

async function lookup(hash) {
  const response = await fetch(`${horizonUrl}/transactions/${hash}`, { signal: AbortSignal.timeout(20_000) });
  // A hash is saved before its transaction is sent, so it may never have reached the network.
  if (response.status === 404) return;
  if (!response.ok) throw new Error(`Horizon answered ${response.status} for ${hash}`);
  const { ledger, created_at, successful } = await response.json();
  return { ledger, ts: Date.parse(created_at) / 1000, ...(successful === false && { failed: true }) };
}
