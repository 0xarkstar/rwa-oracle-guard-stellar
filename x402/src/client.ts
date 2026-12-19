import { pathToFileURL } from "node:url";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { deployment, loadKey, network, SetupError, type Deployment } from "./config.js";

export function agentClient(ids: Deployment, scheme: ExactStellarScheme) {
  const tokens = ["tUSTRY", "tUSDC"] as const;
  let selected: typeof tokens[number] | undefined;
  const client = new x402Client((_version, choices) => {
    for (const token of tokens) {
      const offer = choices.find(r => r.asset === ids[token] && r.payTo === ids.distributor);
      if (offer) {
        selected = token;
        return offer;
      }
    }
    throw new Error("No supported payment to the distributor");
  }).register(network, scheme).setSpendControls({
    allowedAssets: tokens.map(token => ({ network, asset: ids[token], maxAmountPerPayment: "10000000" })),
  });
  return { client, selected: () => selected };
}

async function main() {
  const ids = deployment();
  const signer = createEd25519Signer(loadKey("agent").secret(), network);
  const agent = agentClient(ids, new ExactStellarScheme(signer));
  const pay = wrapFetchWithPayment(fetch, agent.client);
  const asset = encodeURIComponent(process.argv[2] ?? "tUSTRY");
  const response = await pay("http://127.0.0.1:4020/v1/signal/" + asset, { redirect: "error" });
  const header = response.headers.get("PAYMENT-RESPONSE");
  if (!response.ok || !header) throw new SetupError("No confirmed payment. HTTP " + response.status);
  const receipt = decodePaymentResponseHeader(header);
  if (!receipt.success || !receipt.transaction || !agent.selected()) throw new SetupError("Missing settlement");
  console.log("Paid", agent.selected(), "tx", receipt.transaction);
  console.log(await response.json());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof SetupError ? error.message : "Signal request failed");
    process.exitCode = 1;
  });
}
