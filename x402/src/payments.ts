import { x402Facilitator } from "@x402/core/facilitator";
import { x402ResourceServer } from "@x402/express";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme as FacilitatorScheme } from "@x402/stellar/exact/facilitator";
import { ExactStellarScheme as ServerScheme } from "@x402/stellar/exact/server";
import { network, SetupError, type Deployment } from "./config.js";
import type { Report } from "./guard.js";

export async function payments(secret: string) {
  const facilitator = new x402Facilitator().register(network,
    new FacilitatorScheme([createEd25519Signer(secret, network)]));
  const server = new x402ResourceServer({
    getSupported: async () => {
      const supported = facilitator.getSupported();
      return { ...supported, kinds: supported.kinds.map(kind => ({ ...kind, network } as const)) };
    },
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
  }).register(network, new ServerScheme());
  await server.initialize();
  return server;
}

export function dollars(value: string) {
  if (!/^\d+(\.\d{1,7})?$/.test(value)) throw new SetupError("Expected USD with up to seven decimal places");
  const [whole, fraction = ""] = value.split(".");
  const amount = BigInt(whole + fraction.padEnd(7, "0"));
  if (amount <= 0n) throw new SetupError("Expected a positive USD price");
  return amount;
}

export function offers(ids: Deployment) {
  let snapshot: { epoch: number; price: bigint } | undefined;
  return (usd: bigint, treasury: Pick<Report, "state" | "price"> | undefined, now = Date.now()) => {
    const option = (asset: string, amount: bigint) => ({
      network, scheme: "exact", payTo: ids.distributor, maxTimeoutSeconds: 60,
      price: { asset, amount: amount.toString() },
    } as const);
    const options = [option(ids.tUSDC, usd)];
    if (treasury?.state[0] === "Normal" && treasury.price > 0n) {
      // Freeze only the reference price. A new state applies even within the quoted minute.
      const epoch = Math.floor(now / 60000);
      if (snapshot?.epoch !== epoch) snapshot = { epoch, price: treasury.price };
      const { price } = snapshot;
      options.push(option(ids.tUSTRY, (usd * 10n ** 14n + price - 1n) / price));
    } else {
      snapshot = undefined;
    }
    return options;
  };
}
