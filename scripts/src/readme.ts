import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { recordPath, type Run, type Transaction } from "./attack/record.js";
import { attackHashes, fill, fillEvidence, linked, makerReturn, readmeBlock, type ChainFacts, type NavRecord } from "./blend/readme.js";
import { read as call, server } from "./deploy/rpc.js";

const root = new URL("../../", import.meta.url);
const factsPath = "scripts/src/blend/chain-facts.json";
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

async function horizon(hash: string) {
  const response = await fetch("https://horizon-testnet.stellar.org/transactions/" + hash);
  if (!response.ok) throw new Error(`Horizon answered ${response.status} for ${hash}`);
  return await response.json() as { successful: boolean; fee_charged: string; created_at: string };
}

async function rent(hash: string) {
  const answer = await server.getTransaction(hash);
  if (answer.status === rpc.Api.GetTransactionStatus.NOT_FOUND) throw new Error("RPC no longer has " + hash);
  const meta = answer.resultMetaXdr;
  const ext = meta.type === "v4" ? meta.v4.sorobanMeta?.ext : undefined;
  return String(ext?.type === "v1" ? ext.v1.rentFeeCharged : 0n);
}

// Reflector's testnet price of XLM in the 300-second round of the loan requests.
async function xlmPrice(oracle: string, reader: string, at: number) {
  const asset = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol("XLM")]);
  const price = await call(reader, oracle, "price", asset, nativeToScVal(BigInt(at), { type: "u64" })) as { price: bigint } | null;
  if (!price) throw new Error("Reflector has no XLM price for that time any more");
  return (Number(price.price) / 1e14).toFixed(6);
}

// RPC and Reflector forget after some days, so what they said is kept in a file. Horizon is asked every time.
async function chainFacts(file: string, record: NavRecord, oracle: string, reader: string): Promise<ChainFacts> {
  const stored: ChainFacts | undefined = existsSync(new URL(factsPath, root)) ? JSON.parse(read(factsPath)) : undefined;
  const known = stored?.record === file ? stored : undefined;
  const transactions: ChainFacts["transactions"] = {};
  for (const hash of [...attackHashes(record), makerReturn(record)]) {
    const { fee_charged: fee, created_at: closedAt } = await horizon(hash);
    transactions[hash] = { fee, rent: known?.transactions[hash]?.rent ?? await rent(hash), closedAt };
  }
  const requested = Date.parse(record.summary!.marketHours.loansRequestedAt) / 1000;
  const xlmPriceAt = requested - requested % 300;
  return { record: file, xlmUsd: known?.xlmUsd ?? await xlmPrice(oracle, reader, xlmPriceAt), xlmPriceAt, transactions };
}

async function main() {
  const [path, ...rest] = process.argv.slice(2);
  if (!path || rest.length) throw new Error("Usage: npm --prefix scripts run readme -- runs/blend-nav-<time>.json");
  const file = "runs/" + basename(path);
  const record: NavRecord = JSON.parse(read(file));
  if (file !== recordPath(record as Pick<Run, "scenario" | "startedAt">)) throw new Error("The file name does not match the record");
  const deployment = JSON.parse(read("deployments/testnet.json")) as {
    blendNav?: { setup: Transaction[] }; publicKeys: { agent: string }; externalOracles: { reflectorCex: { contractId: string } };
  };
  if (!deployment.blendNav) throw new Error("deployments/testnet.json has no blendNav");
  // A record of a local fork looks the same, but testnet does not know its transactions.
  for (const { hash, successful } of linked(record)) {
    if ((await horizon(hash)).successful !== successful) throw new Error("Unexpected outcome of " + hash);
  }
  const facts = await chainFacts(file, record, deployment.externalOracles.reflectorCex.contractId, deployment.publicKeys.agent);
  const texts = {
    "README.md": fill(read("README.md"), "blend-result", readmeBlock(record, facts)),
    "docs/evidence.md": fillEvidence(read("docs/evidence.md"), record, facts, deployment.blendNav.setup),
    [factsPath]: JSON.stringify(facts, null, 2) + "\n",
  };
  for (const [name, text] of Object.entries(texts)) writeFileSync(new URL(name, root), text);
}

await main().catch(error => {
  console.error("README not changed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
