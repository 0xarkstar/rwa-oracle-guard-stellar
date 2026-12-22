// A visitor's own attack on testnet: one call of contracts/playground, signed by a throwaway account.
// Mock feeds and guards of our own. No lending pool is involved, so amounts are what a pool would lend.
import {
  Contract, Keypair, nativeToScVal, rpc, scValToNative as native, TransactionBuilder, type Transaction, type xdr,
} from "@stellar/stellar-sdk";
import { reasons } from "../../../shared/guard";
import { padResources } from "../../../shared/soroban";
import { deployment } from "./deployment";
import { priceDecimals, usd } from "./format";
import type { GuardState } from "./live";

// MAX_PRICE in contracts/playground/src/lib.rs.
export const maxPriceUsd = 1000;
const friendbotUrl = "https://friendbot.stellar.org/";
const waitSecs = 90;

export type FeedAnswer = { price: string; wouldLend: string };
export type GuardAnswer = { price: string | null; state: GuardState; reasons: string[]; wouldLend: string };
// USD amounts are exact decimal text. `wouldLend` is for 1 tUSTRY.
export type Attack = {
  hash: string; explorerUrl: string; ledger: number; ts: number; account: string;
  attackPrice: string; nav: string; collateralFactor: number;
  singleFeed: FeedAnswer; guardWithoutNav: GuardAnswer; guardWithNav: GuardAnswer;
};
export type AttackStep = "funding" | "simulating" | "sending" | "confirming";
export type AttackProblem =
  | "price" | "friendbot-limit" | "friendbot" | "simulation" | "rejected" | "failed" | "timeout" | "network";

// The message is written for the visitor. `hash` is set once a transaction was sent.
export class AttackError extends Error {
  constructor(readonly problem: AttackProblem, message: string, readonly hash?: string) {
    super(message);
    this.name = "AttackError";
  }
}

type Server = Pick<rpc.Server,
  "getAccount" | "getLatestLedger" | "simulateTransaction" | "sendTransaction" | "getTransaction">;
type StoredGuardAnswer = { price?: bigint | null; state: [GuardState]; reasons: number; would_lend: bigint };
type StoredOutcome = {
  attack_price: bigint; nav: bigint; collateral_factor_bps: number; timestamp: bigint;
  single_feed: { price: bigint; would_lend: bigint };
  guard_without_nav: StoredGuardAnswer; guard_with_nav: StoredGuardAnswer;
};

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
export const attackUrl = (hash: string) => "https://stellar.expert/explorer/testnet/tx/" + hash;

export function parsePrice(text: string): bigint {
  const [, whole, fraction = ""] = /^(\d{1,4})(?:\.(\d{1,14}))?$/.exec(text.trim()) ?? [];
  const price = whole === undefined ? 0n : BigInt(whole + fraction.padEnd(priceDecimals, "0"));
  if (price < 1n || price > BigInt(maxPriceUsd) * 10n ** BigInt(priceDecimals)) {
    throw new AttackError("price", `Enter a price above 0 and up to ${maxPriceUsd} USD, with at most ${priceDecimals} decimals.`);
  }
  return price;
}

export function decodeOutcome(value: xdr.ScVal) {
  const o: StoredOutcome = native(value);
  const guard = (a: StoredGuardAnswer): GuardAnswer => ({
    price: a.price == null ? null : usd(a.price), state: a.state[0], reasons: reasons(a.reasons), wouldLend: usd(a.would_lend),
  });
  return {
    ts: Number(o.timestamp), attackPrice: usd(o.attack_price), nav: usd(o.nav),
    collateralFactor: o.collateral_factor_bps / 10_000,
    singleFeed: { price: usd(o.single_feed.price), wouldLend: usd(o.single_feed.would_lend) },
    guardWithoutNav: guard(o.guard_without_nav), guardWithNav: guard(o.guard_with_nav),
  };
}

async function fund(server: Server, address: string) {
  let answer: Response;
  try {
    answer = await fetch(friendbotUrl + "?addr=" + address, { signal: AbortSignal.timeout(30_000) });
  } catch {
    // A browser also ends up here when a refusal carries no CORS header.
    throw new AttackError("friendbot", "Friendbot, the testnet faucet, did not answer. It may be limiting requests. Try again in a minute.");
  }
  if (answer.status === 429) {
    throw new AttackError("friendbot-limit", "Friendbot, the testnet faucet, limits how many accounts it funds. Try again in a few minutes.");
  }
  if (!answer.ok) throw new AttackError("friendbot", `Friendbot, the testnet faucet, answered with error ${answer.status}. Try again later.`);
  // RPC can be a ledger or two behind Friendbot.
  for (let left = 15; ; left--) {
    try {
      await server.getAccount(address);
      return;
    } catch (error) {
      if (!left) throw error;
      await sleep(1000);
    }
  }
}

async function prepare(server: Server, key: Keypair, price: bigint) {
  const [account, { closeTime }] = await Promise.all([server.getAccount(key.publicKey()), server.getLatestLedger()]);
  // Ledger time, because the visitor's clock can be wrong.
  const maxTime = Number(closeTime) + waitSecs - 30;
  const tx = new TransactionBuilder(account, {
    fee: "100000", networkPassphrase: deployment.networkPassphrase, timebounds: { minTime: 0, maxTime },
  }).addOperation(new Contract(deployment.playground.contract).call("attack", nativeToScVal(price, { type: "i128" }))).build();
  const simulated = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(simulated)) {
    const [reason] = simulated.error.split("\n");
    throw new AttackError("simulation", `The test run before sending failed, so nothing was sent. ${reason}`);
  }
  padResources(simulated.transactionData, false);
  const ready = rpc.assembleTransaction(tx, simulated).build();
  ready.sign(key);
  return { tx: ready, hash: Array.from(ready.hash(), b => b.toString(16).padStart(2, "0")).join("") };
}

async function send(server: Server, tx: Transaction, hash: string) {
  for (let left = 3; ; left--) {
    // After a lost answer the transaction may still be on its way, so only its hash can tell.
    const sent = await server.sendTransaction(tx).catch(() => undefined);
    if (sent?.status === "TRY_AGAIN_LATER" && left) await sleep(3000);
    else if (sent?.status === "TRY_AGAIN_LATER" || sent?.status === "ERROR") {
      const detail = sent.errorResult ? ` (${sent.errorResult.result.type})` : "";
      throw new AttackError("rejected", `Testnet did not accept the transaction${detail}. Try again in a minute.`, hash);
    } else return;
  }
}

async function confirm(server: Server, tx: Transaction, hash: string) {
  const deadline = Date.now() + waitSecs * 1000;
  const maxTime = Number(tx.timeBounds!.maxTime);
  while (Date.now() < deadline) {
    await sleep(1000);
    const found = await server.getTransaction(hash).catch(() => undefined);
    if (found?.status === "SUCCESS" || found?.status === "FAILED") return found;
    if (found && found.latestLedgerCloseTime > maxTime) break;
  }
  throw new AttackError("timeout", "Testnet did not confirm the transaction in time. The explorer shows whether it still arrived.", hash);
}

// One attack from a new account. The key exists only inside this call.
export async function attackPrice(
  priceUsd: string,
  onStep: (step: AttackStep) => void = () => {},
  server: Server = new rpc.Server(deployment.rpcUrl, { timeout: 15_000 }),
): Promise<Attack> {
  const price = parsePrice(priceUsd);
  const key = Keypair.random();
  const account = key.publicKey();
  try {
    onStep("funding");
    await fund(server, account);
    // The day's first call also publishes the NAV, and an entry can expire after the simulation.
    // Such a transaction fails without effect, and a fresh simulation covers it.
    for (let last = false; ; last = true) {
      onStep("simulating");
      const { tx, hash } = await prepare(server, key, price);
      onStep("sending");
      await send(server, tx, hash);
      onStep("confirming");
      const result = await confirm(server, tx, hash);
      if (result.status === "SUCCESS" && result.returnValue) {
        return { hash, explorerUrl: attackUrl(hash), ledger: result.ledger, account, ...decodeOutcome(result.returnValue) };
      }
      if (last) throw new AttackError("failed", "The transaction failed on testnet and changed nothing. Try again.", hash);
    }
  } catch (error) {
    if (error instanceof AttackError) throw error;
    const reason = (error as { message?: string } | null)?.message ?? String(error);
    throw new AttackError("network", `Testnet did not answer as expected: ${reason}`);
  }
}
