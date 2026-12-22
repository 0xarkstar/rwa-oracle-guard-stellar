import { setTimeout as wait } from "node:timers/promises";
import { Keypair } from "@stellar/stellar-sdk";
import { i128 } from "../attack/testnet.js";
import type { Transaction } from "../attack/record.js";
import { client } from "../blend/chain.js";
import { decodeReasons } from "../deploy/guardConfig.js";
import { decimal, loadDeployment, scale } from "../deploy/plan.js";
import { server } from "../deploy/rpc.js";
import type { WithPlayground } from "./deploy.js";

export type Outcome = {
  attack_price: bigint; nav: bigint; collateral_factor_bps: number; timestamp: bigint;
  single_feed: { price: bigint; would_lend: bigint };
} & Record<"guard_without_nav" | "guard_with_nav", {
  price: bigint | null; state: [string]; reasons: number; would_lend: bigint;
}>;

// The contract counts only the collateral factor. The recorded pools also divide a loan's value by this
// liability factor of CETES, as the page does.
const loanBps = 9000n;

export function parsePrice(text: string | undefined) {
  const [, whole, fraction = ""] = /^(\d{1,4})(?:\.(\d{1,14}))?$/.exec(text ?? "") ?? [];
  const price = whole === undefined ? 0n : BigInt(whole) * scale + BigInt(fraction.padEnd(14, "0"));
  if (price < 1n || price > 1000n * scale) {
    throw new Error("Give a price above 0 and up to 1000 USD, with at most 14 decimals");
  }
  return price;
}

export function lines(o: Outcome) {
  const answer = (name: string, a: { price: bigint | null; would_lend: bigint }, state = "") =>
    `${name}: ${a.price == null ? "no price" : "USD " + decimal(a.price)}${state}. ` +
    `A pool would lend USD ${decimal(a.would_lend * loanBps / 10_000n)} against 1 tUSTRY.`;
  const guard = (name: string, a: Outcome["guard_with_nav"]) =>
    answer(name, a, `, ${a.state[0]} ${decodeReasons(a.reasons).join(" ")}`.trimEnd());
  return [
    `False price in both mock feeds: USD ${decimal(o.attack_price)}. NAV: USD ${decimal(o.nav)}.`,
    answer("One feed", o.single_feed),
    guard("Two feeds, guard without the NAV", o.guard_without_nav),
    guard("Two feeds, guard with the NAV", o.guard_with_nav),
    `These amounts use the collateral factor ${o.collateral_factor_bps / 10_000} times ${Number(loanBps) / 10_000} for the loan, like our recorded pools. ` +
      "The amounts in the transaction use only the first. No lending pool is involved.",
  ];
}

export async function attack(price: bigint) {
  const { playground }: WithPlayground = loadDeployment();
  if (!playground) throw new Error("Run playground -- deploy first");
  const key = Keypair.random();
  const funded = await fetch("https://friendbot.stellar.org/?addr=" + key.publicKey());
  if (!funded.ok) throw new Error(`Friendbot answered ${funded.status}. Try again later`);
  // RPC can be a ledger behind Friendbot.
  for (let left = 10; ; left--) {
    try {
      await server.getAccount(key.publicKey());
      break;
    } catch (error) {
      if (!left) throw error;
      await wait(1000);
    }
  }
  const transactions: Transaction[] = [];
  const outcome: Outcome = await client(transactions).call("attack", key, playground.contract, "attack", i128(price));
  for (const line of lines(outcome)) console.log(line);
  console.log("https://stellar.expert/explorer/testnet/tx/" + transactions[0].hash);
}
