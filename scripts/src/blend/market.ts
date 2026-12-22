import { Operation, type Horizon } from "@stellar/stellar-sdk";
import { demoAssets } from "../testnet.js";

// What the attacker does on the order book. Only attacker accounts sign these operations.
type Price = { n: number; d: number };
export type Ask = { amount: string; price_r: Price };
const one = 10_000_000n;

export function units(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(7, "0"));
}
export const amount = (value: bigint) => `${value / one}.${String(value % one).padStart(7, "0")}`;

// Everything on the ask side at the posted prices.
export function sweepCost(asks: Ask[]) {
  if (!asks.length) throw new Error("There are no asks to buy");
  return asks.reduce((sum, { amount: size, price_r: { n, d } }) => ({
    tUSTRY: sum.tUSTRY + units(size),
    tUSDC: sum.tUSDC + (units(size) * BigInt(n) + BigInt(d) - 1n) / BigInt(d),
  }), { tUSTRY: 0n, tUSDC: 0n });
}

export function buy(issuer: string, buyer: string, tUSTRY: bigint, maxTUSDC: bigint) {
  const pair = demoAssets(issuer);
  return Operation.pathPaymentStrictReceive({
    destination: buyer, sendAsset: pair.tUSDC, sendMax: amount(maxTUSDC), destAsset: pair.tUSTRY, destAmount: amount(tUSTRY),
  });
}

export function ask(issuer: string, tUSTRY: bigint, price: Price, offerId = "0") {
  const { tUSTRY: selling, tUSDC: buying } = demoAssets(issuer);
  return Operation.manageSellOffer({ selling, buying, amount: amount(tUSTRY), price, offerId });
}

export function asksOf(offers: Horizon.ServerApi.OfferRecord[], issuer: string) {
  return offers.filter(({ selling, buying }) => selling.asset_code === "tUSTRY" && buying.asset_code === "tUSDC" &&
    selling.asset_issuer === issuer && buying.asset_issuer === issuer);
}

// The maker's quotes that the attacker bought, at the same prices and sizes.
export function replenish(issuer: string, before: Ask[], now: Ask[]) {
  return before.filter(({ price_r: { n, d } }) => !now.some(a => a.price_r.n * d === n * a.price_r.d))
    .map(a => ask(issuer, units(a.amount), a.price_r));
}

type Wallets = { tUSDC: bigint }[];
// The most tUSDC the attacker accounts had to bring, from their balances. The first
// account gets the second one's payment only after both purchases are funded.
export function capital({ start, swept, bought }: Record<"start" | "swept" | "bought", Wallets>) {
  const asks = start[0].tUSDC - swept[0].tUSDC;
  const own = swept[1].tUSDC - bought[1].tUSDC;
  return { asks: amount(asks), ownTrade: amount(own), total: amount(asks + own) };
}
