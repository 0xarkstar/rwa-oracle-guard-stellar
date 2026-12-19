import type { rpc, Transaction } from "@stellar/stellar-sdk";

export async function submit(server: rpc.Server, tx: Transaction, step: string) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { status, hash } = await server.sendTransaction(tx);
    if (status === "TRY_AGAIN_LATER") {
      if (attempt === maxAttempts) {
        throw new Error(`RPC submission TRY_AGAIN_LATER after ${attempt} attempts (${hash})`);
      }
      await new Promise(resolve => setTimeout(resolve, 5000));
      continue;
    }
    if (status !== "PENDING" && status !== "DUPLICATE") {
      throw new Error(`RPC submission ${status} (${hash})`);
    }
    console.log(step, "transaction", hash);
    const result = await server.pollTransaction(hash, { attempts: 60 });
    if (result.status !== "SUCCESS") throw new Error("RPC confirmation " + result.status);
    return;
  }
}
