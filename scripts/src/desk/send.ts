import { Contract, rpc, scValToNative, TransactionBuilder, xdr, type Keypair } from "@stellar/stellar-sdk";
import { allowNextCheckpoints } from "../../../shared/checkpoints.js";
import { padResources } from "../../../shared/soroban.js";
import type { Transaction } from "../attack/record.js";
import { server } from "../deploy/rpc.js";
import { txOptions } from "../setup.js";
import { submit } from "../submit.js";

// Simulates and sends one attack, with room for what other visitors do between the two.
export async function sendAttack(transactions: Transaction[], step: string, key: Keypair, desk: string, args: xdr.ScVal[]) {
  const tx = new TransactionBuilder(await server.getAccount(key.publicKey()), txOptions)
    .addOperation(new Contract(desk).call("attack", ...args)).setTimeout(180).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const { resources, resourceFee } = sim.transactionData.build();
  const simulated = {
    instructions: resources.instructions, diskReadBytes: resources.diskReadBytes, writeBytes: resources.writeBytes,
    footprintEntries: resources.footprint.readOnly.length + resources.footprint.readWrite.length,
    writeEntries: resources.footprint.readWrite.length, resourceFee,
  };
  allowNextCheckpoints(sim.transactionData, xdr);
  padResources(sim.transactionData, false);
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(key);
  const hash = Buffer.from(prepared.hash()).toString("hex");
  transactions.push({ step, hash });
  const outcome = scValToNative((await submit(server, prepared, step))!);
  const { feeCharged } = (await server.getTransaction(hash) as rpc.Api.GetSuccessfulTransactionResponse).resultXdr;
  return { hash, outcome, simulated, feeCharged };
}
