import {
  Account, Contract, rpc, scValToNative, TransactionBuilder, type Keypair, type xdr,
} from "@stellar/stellar-sdk";
import { txOptions } from "../setup.js";
import { confirmedResult, prepareWrite, submit, withResourceRetry } from "../submit.js";
import type { Deployment } from "./plan.js";
import { network } from "../testnet.js";

export const server = new rpc.Server(network.rpcUrl);

export async function read(source: string, id: string, method: string, ...args: xdr.ScVal[]) {
  const tx = new TransactionBuilder(new Account(source, "0"), txOptions)
    .addOperation(new Contract(id).call(method, ...args)).setTimeout(180).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`);
  if (!sim.result || rpc.Api.isSimulationRestore(sim)) throw new Error(`Unavailable ${method} on ${id}`);
  return scValToNative(sim.result.retval);
}

// Record the hash before submission. A lost RPC response must not cause a
// second fund or create_market. The caller checkpoints the result and clears
// the hash together after confirmation.
export function writer(pending: NonNullable<Deployment["pending"]>, save: () => void) {
  function failed() {
    delete pending.transaction;
    save();
  }
  async function attempt(key: Keypair, op: xdr.Operation | xdr.Operation[], step: string, retry: boolean) {
    const previous = pending.transaction;
    if (previous) {
      if (previous.step !== step) throw new Error("Unconfirmed step: " + previous.step);
      const status = await server.pollTransaction(previous.hash, { attempts: 60 });
      const expired = previous.maxTime && Number(status.latestLedgerCloseTime) > previous.maxTime;
      if (status.status !== "NOT_FOUND" || !expired || !previous.sequence) {
        const result = confirmedResult(status, failed);
        delete pending.transaction;
        return result && scValToNative(result);
      }
    }
    const account = await server.getAccount(key.publicKey());
    if (previous?.sequence) {
      // Retry an expired transaction only if its sequence is still unused.
      if (BigInt(account.sequenceNumber()) >= BigInt(previous.sequence)) {
        throw new Error("Unconfirmed transaction with consumed sequence: " + previous.hash);
      }
      failed();
    }
    const builder = new TransactionBuilder(account, txOptions);
    for (const operation of Array.isArray(op) ? op : [op]) builder.addOperation(operation);
    const tx = builder.setTimeout(180).build();
    // The two classic SDEX trades need no Soroban simulation.
    const prepared = Array.isArray(op) ? tx : await prepareWrite(server, tx, retry);
    prepared.sign(key);
    pending.transaction = {
      step, hash: Buffer.from(prepared.hash()).toString("hex"), sequence: prepared.sequence,
      maxTime: Number(prepared.timeBounds!.maxTime), retry,
    };
    save();
    const result = await submit(server, prepared, step, failed);
    delete pending.transaction;
    return result && scValToNative(result);
  }
  return (key: Keypair, op: xdr.Operation | xdr.Operation[], step: string) =>
    Array.isArray(op) ? attempt(key, op, step, false)
      : withResourceRetry(retry => attempt(key, op, step, retry), pending.transaction?.retry);
}

export async function codeHash(id: string) {
  const { entries } = await server.getLedgerEntries(new Contract(id).getFootprint());
  const entry = entries[0]?.val;
  if (entry?.type !== "contractData" || entry.value.val.type !== "scvContractInstance") return;
  const executable = entry.value.val.instance.executable;
  if (executable.type === "contractExecutableWasm") return executable.wasmHash.toString();
}
