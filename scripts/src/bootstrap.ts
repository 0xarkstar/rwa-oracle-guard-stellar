import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  Asset, Contract, Horizon, Keypair, NetworkError, NotFoundError,
  Operation, rpc, TransactionBuilder, TransactionFailedError,
} from "@stellar/stellar-sdk";
import { buildSetup, seedStage, setupTransaction, txOptions } from "./setup.js";
import { submit } from "./submit.js";
import { demoAssets, deployment, deploymentFile, loadKeys, network, roles, type Role } from "./testnet.js";

const horizon = new Horizon.Server(network.horizonUrl);
const server = new rpc.Server(network.rpcUrl);
let step = "check arguments";

async function fundedAccount(id: string) {
  try {
    return await horizon.loadAccount(id);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
  }
  const response = await fetch("https://friendbot.stellar.org/?addr=" + id);
  if (!response.ok) throw new Error("Friendbot HTTP " + response.status);
  return horizon.loadAccount(id);
}

async function deploySac(asset: Asset, payer: Keypair) {
  const contract = new Contract(asset.contractId(network.networkPassphrase));
  const { entries } = await server.getLedgerEntries(contract.getFootprint());
  if (entries.length) return;
  const account = await server.getAccount(payer.publicKey());
  const unsigned = new TransactionBuilder(account, txOptions)
    .addOperation(Operation.createStellarAssetContract({ asset })).setTimeout(180).build();
  const tx = await server.prepareTransaction(unsigned);
  tx.sign(payer);
  await submit(server, tx, step);
}

async function main() {
  const prepare = process.argv[2] === "--prepare-only";
  if (process.argv.length > (prepare ? 3 : 2)) throw new Error("Expected only --prepare-only or no arguments");
  if (prepare && existsSync(deploymentFile) &&
      JSON.parse(readFileSync(deploymentFile, "utf8")).status === "deployed") {
    throw new Error("Cannot replace a deployed configuration with a preview");
  }
  step = "read or create .keys/testnet.json";
  let keys;
  try {
    keys = loadKeys();
  } catch {
    // JSON parse errors can include the contents of the key file.
    throw new Error("Check key file permissions and the role entries");
  }
  if (!prepare) {
    const accounts = {} as Record<Role, Horizon.AccountResponse>;
    for (const role of roles) {
      step = "load or fund " + role;
      accounts[role] = await fundedAccount(keys[role].publicKey());
    }
    step = "load or fund admin";
    await fundedAccount(keys.admin.publicKey());
    step = "check market seed progress";
    const stage = await seedStage(horizon, accounts);
    for (const item of buildSetup(accounts, stage)) {
      step = item.step;
      const tx = setupTransaction(accounts, item);
      tx.sign(keys[item.role]);
      await submit(server, tx, step);
    }
    for (const asset of Object.values(demoAssets(keys.issuer.publicKey()))) {
      step = "deploy SAC for " + asset.code;
      await deploySac(asset, keys.agent);
    }
  }
  step = "write deployments/testnet.json";
  mkdirSync(new URL(".", deploymentFile), { recursive: true });
  const output = deployment(keys, prepare ? "prepared" : "deployed");
  const previous = existsSync(deploymentFile) ? JSON.parse(readFileSync(deploymentFile, "utf8")) : undefined;
  const sameKeys = Object.entries(output.publicKeys).every(([role, id]) => previous?.publicKeys?.[role] === id);
  writeFileSync(deploymentFile, JSON.stringify(sameKeys ? { ...previous, ...output } : output, null, 2) + "\n");
  console.log("deployments/testnet.json", output.status);
}

main().catch(error => {
  const detail = error instanceof TransactionFailedError ? error.getResultCodes()
    : error instanceof NetworkError ? error.response.status : error.message;
  console.error("Bootstrap failed during", step, detail);
  process.exitCode = 1;
});
