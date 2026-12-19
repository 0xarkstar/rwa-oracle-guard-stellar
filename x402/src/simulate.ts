import { readFileSync } from "node:fs";
import {
  Address, Contract, Networks, TransactionBuilder, nativeToScVal as sc, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";

const { publicKeys, assets } = JSON.parse(readFileSync(new URL("../../deployments/testnet.json", import.meta.url), "utf8"));
const server = new rpc.Server("https://soroban-testnet.stellar.org");
const from = publicKeys.agent;
const to = publicKeys.distributor;
for (const token of ["tUSTRY", "tUSDC"]) {
  const id = assets[token].sacId;
  const source = await server.getAccount(publicKeys.marketMaker);
  const tx = new TransactionBuilder(source, { networkPassphrase: Networks.TESTNET, fee: "200000" })
    .addOperation(new Contract(id).call("transfer",
      sc(from, { type: "address" }), sc(to, { type: "address" }), sc(100000n, { type: "i128" })))
    .setTimeout(60).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(token + " simulation failed");
  const events = sim.events.map(e => e.event).filter(e => e.type.name === "contract");
  const event = events[0];
  const body = event?.body.v0;
  if (events.length !== 1 || !event.contractId ||
      Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString() !== id ||
      body.topics[0].type !== "scvSymbol" || scValToNative(body.topics[0]) !== "transfer" ||
      scValToNative(body.topics[1]) !== from || scValToNative(body.topics[2]) !== to ||
      body.data.type !== "scvI128" || scValToNative(body.data) !== 100000n) {
    throw new Error(token + " has incompatible SAC events");
  }
  console.log(token, "ledger", sim.latestLedger, "one transfer(agent, distributor), bare i128 100000");
}
