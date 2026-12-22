import { setTimeout as wait } from "node:timers/promises";
import type { Horizon, rpc } from "@stellar/stellar-sdk";

const pauses = [1000, 3000, 6000, 10_000, 20_000];

// No answer, too many requests or a server error. Everything else is an answer.
function transient(error: unknown) {
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  return status === undefined ? error instanceof Error : status === 429 || status >= 500;
}

// Repeats reads that got no answer.
export function patientReads(client: Horizon.Server["httpClient"], waits = pauses) {
  for (const method of ["get", "post"] as const) {
    const request = client[method].bind(client) as (...args: unknown[]) => Promise<unknown>;
    client[method] = (async (...args: unknown[]) => {
      for (let i = 0; ; i++) {
        try {
          return await request(...args);
        } catch (error) {
          const sends = (args[1] as { method?: string } | undefined)?.method === "sendTransaction";
          if (sends || i === waits.length || !transient(error)) throw error;
          await wait(waits[i]);
        }
      }
    }) as never;
  }
}

// Sends the same signed transaction again when the reply is lost. It has one hash and one
// sequence number, so it cannot run twice. After a lost reply an ERROR can mean that the
// first copy landed. The caller then learns the outcome from the chain, by the hash.
export function patientSends(server: Pick<rpc.Server, "sendTransaction">, waits = pauses) {
  const send = server.sendTransaction.bind(server);
  server.sendTransaction = async tx => {
    for (let i = 0; i <= waits.length; i++) {
      try {
        const sent = await send(tx);
        return i && sent.status === "ERROR" ? { ...sent, status: "PENDING" } : sent;
      } catch (error) {
        if (!transient(error)) throw error;
        if (i < waits.length) await wait(waits[i]);
      }
    }
    return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") } as rpc.Api.SendTransactionResponse;
  };
}
