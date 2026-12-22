import { Account, Contract, Networks, StrKey, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import { mainnetRpcUrls, readSource, sources, type Call, type Reading, type SourceKey } from "../../shared/ustry.js";
import { asset } from "./wire.js";

const nobody = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));

// Read-only. Nothing on mainnet is signed or sent.
export function simulator(server: Pick<rpc.Server, "simulateTransaction">): Call {
  return async (contract, method, token) => {
    const args = token ? [asset(["Stellar", token])] : [];
    const tx = new TransactionBuilder(new Account(nobody, "0"), { fee: "100", networkPassphrase: Networks.PUBLIC })
      .addOperation(new Contract(contract).call(method, ...args)).setTimeout(0).build();
    const sim = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error("Simulation failed for " + method);
    return scValToNative(sim.result.retval);
  };
}

// The keeper waits for these reads, so a server that never answers must not hold it up for long.
const calls = mainnetRpcUrls.map(url => simulator(new rpc.Server(url, { timeout: 5_000 })));

// Asks all servers at once and takes the first good answer.
export async function readMainnet(key: SourceKey): Promise<Reading> {
  return Promise.any(calls.map(call => readSource(sources[key], call)));
}
