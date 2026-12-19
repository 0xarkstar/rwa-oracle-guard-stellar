import type { rpc, Transaction } from "@stellar/stellar-sdk";

export async function confirm(server: rpc.Server, hash: string, failed?: () => void) {
  const result = await server.pollTransaction(hash, { attempts: 60 });
  if (result.status === "FAILED") failed?.();
  if (result.status !== "SUCCESS") throw new Error("RPC confirmation " + result.status);
  return result.returnValue;
}

export async function submit(server: rpc.Server, tx: Transaction, step: string, failed?: () => void) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { status, hash } = await server.sendTransaction(tx);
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
      throw new Error(`RPC submission ${status} (${hash})`);
    }
    console.log(step, "transaction", hash);
    return confirm(server, hash, failed);
  }
}
