import { Account, Contract, Networks, rpc, scValToNative, TransactionBuilder } from "@stellar/stellar-sdk";
import { mainnetRpcUrls, problem, readSource, sources, type Call } from "../../../shared/ustry.js";
import { assetScVal } from "../deploy/guardConfig.js";

const server = new rpc.Server(mainnetRpcUrls[0]);
// Simulated only. Nothing is signed or sent on mainnet.
const call: Call = async (contract, method, asset) => {
  const args = asset ? [assetScVal({ tag: "Stellar", values: [asset] })] : [];
  const tx = new TransactionBuilder(new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0"),
    { fee: "100", networkPassphrase: Networks.PUBLIC }).addOperation(new Contract(contract).call(method, ...args)).setTimeout(0).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error(`Mainnet ${contract} did not answer ${method}`);
  return scValToNative(sim.result.retval);
};

export async function mainnetPrice(side: "market" | "value") {
  const source = sources[side === "market" ? "market" : "publishedValue"];
  const reading = await readSource(source, call);
  const wrong = problem(source, reading, BigInt(Math.floor(Date.now() / 1000)));
  if (wrong) throw new Error(`Mainnet ${source.name} price: ${wrong}`);
  return reading;
}
