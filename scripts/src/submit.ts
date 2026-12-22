import { rpc, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { padResources, resourceLimit } from "../../shared/soroban.js";

class ResourceLimitError extends Error {}

export async function withResourceRetry<T>(attempt: (retry: boolean) => Promise<T>, retry = false) {
  try {
    return await attempt(retry);
  } catch (error) {
    if (retry || !(error instanceof ResourceLimitError)) throw error;
    return attempt(true);
  }
}

export async function prepareWrite(server: rpc.Server, tx: Transaction, retry: boolean) {
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  padResources(sim.transactionData, retry);
  return rpc.assembleTransaction(tx, sim).build();
}

function failure(message: string, xdrResult?: xdr.TransactionResult) {
  if (!xdrResult) return new Error(message);
  const result = xdrResult.result;
  const operations = result.type === "txFailed" ? result.value.map(op =>
    op.type === "opInner" ? op.value.value.type : op.type) : [];
  const detail = message + " " + [result.type, ...operations].join(", ");
  return operations.includes(resourceLimit) ? new ResourceLimitError(detail) : new Error(detail);
}

export function confirmedResult(result: rpc.Api.GetTransactionResponse, failed?: () => void) {
  if (result.status === "FAILED") {
    failed?.();
    throw failure("RPC confirmation FAILED", result.resultXdr);
  }
  if (result.status !== "SUCCESS") throw new Error("RPC confirmation " + result.status);
  return result.returnValue;
}

// Up to five attempts with the same signed transaction while the network is busy.
export async function sendAccepted(server: rpc.Server, tx: Transaction, step: string, failed?: () => void) {
  const maxAttempts = 5;
  for (let attempt = 1; ; attempt++) {
    const { status, hash, errorResult } = await server.sendTransaction(tx);
    if (status === "TRY_AGAIN_LATER") {
      if (attempt === maxAttempts) {
        failed?.();
        throw new Error(`RPC submission TRY_AGAIN_LATER after ${attempt} attempts (${hash})`);
      }
      await new Promise(resolve => setTimeout(resolve, 5000));
      continue;
    }
    if (status !== "PENDING" && status !== "DUPLICATE") {
      failed?.();
      throw failure(`RPC submission ${status} (${hash})`, errorResult);
    }
    console.log(step, "transaction", hash);
    return hash;
  }
}

export async function submit(server: rpc.Server, tx: Transaction, step: string, failed?: () => void) {
  const hash = await sendAccepted(server, tx, step, failed);
  return confirmedResult(await server.pollTransaction(hash, { attempts: 60 }), failed);
}
