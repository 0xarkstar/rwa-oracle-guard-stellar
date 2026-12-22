import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  Asset, Contract, Horizon, Keypair, NetworkError,
  Operation, rpc, TransactionBuilder, TransactionFailedError,
} from "@stellar/stellar-sdk";
import { buildSetup, seedStage, setupTransaction, txOptions } from "./setup.js";
import { prepareWrite, submit, withResourceRetry } from "./submit.js";
import { demoAssets, deployment, deploymentFile, fundedAccount, deployRoles, keyFile, loadKeys, network, roles, type Role } from "./testnet.js";

const horizon = new Horizon.Server(network.horizonUrl);
const server = new rpc.Server(network.rpcUrl);
let step = "check arguments";

async function deploySac(asset: Asset, payer: Keypair) {
  const contract = new Contract(asset.contractId(network.networkPassphrase));
  const { entries } = await server.getLedgerEntries(contract.getFootprint());
  if (entries.length) return;
  await withResourceRetry(async retry => {
    const account = await server.getAccount(payer.publicKey());
    const unsigned = new TransactionBuilder(account, txOptions)
      .addOperation(Operation.createStellarAssetContract({ asset })).setTimeout(180).build();
    const tx = await prepareWrite(server, unsigned, retry);
    tx.sign(payer);
    await submit(server, tx, step);
  });
}

async function main() {
  const [flag] = process.argv.slice(2);
  const prepare = flag === "--prepare-only";
  const replace = flag === "--replace-deployment";
  if (process.argv.length > (prepare || replace ? 3 : 2)) {
    throw new Error("Expected --prepare-only, --replace-deployment or no arguments");
  }
  const previous = existsSync(deploymentFile) ? JSON.parse(readFileSync(deploymentFile, "utf8")) : undefined;
  const published = previous?.status === "deployed";
  if (prepare && published) throw new Error("Cannot replace a deployed configuration with a preview");
  const refusal = "deployments/testnet.json holds published IDs that belong to other keys. " +
    "To replace them with a deployment of your own, add -- --replace-deployment";
  // Checked before loadKeys creates a key file.
  if (published && !replace && !existsSync(keyFile)) throw new Error(refusal);
  step = "read or create .keys/testnet.json";
  let keys;
  try {
    keys = loadKeys();
  } catch {
    // JSON parse errors can include the contents of the key file.
    throw new Error("Check key file permissions and the role entries");
  }
  const output = deployment(keys, prepare ? "prepared" : "deployed");
  const sameKeys = Object.entries(output.publicKeys).every(([role, id]) => previous?.publicKeys?.[role] === id);
  if (published && !replace && !sameKeys) throw new Error(refusal);
  if (!prepare) {
    const accounts = {} as Record<Role, Horizon.AccountResponse>;
    for (const role of roles) {
      step = "load or fund " + role;
      accounts[role] = await fundedAccount(horizon, keys[role].publicKey());
    }
    for (const role of deployRoles) {
      step = "load or fund " + role;
      await fundedAccount(horizon, keys[role].publicKey());
    }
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
  writeFileSync(deploymentFile, JSON.stringify(sameKeys ? { ...previous, ...output } : output, null, 2) + "\n");
  console.log("deployments/testnet.json", output.status);
}

main().catch(error => {
  const detail = error instanceof TransactionFailedError ? error.getResultCodes()
    : error instanceof NetworkError ? error.response.status : error.message;
  console.error("Bootstrap failed during", step, detail);
  process.exitCode = 1;
});
