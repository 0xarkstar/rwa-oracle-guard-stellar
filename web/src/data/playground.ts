// A visitor's own attack on testnet: one call of contracts/playground, signed by a throwaway account.
// Mock feeds and guards of our own. No lending pool is involved, so amounts are what a pool would lend.
import {
  Contract, Keypair, type Account, nativeToScVal, rpc, scValToNative as native, TransactionBuilder, type Transaction, type xdr,
} from "@stellar/stellar-sdk";
import { reasons } from "../../../shared/guard";
import { padResources } from "../../../shared/soroban";
import { deployment } from "./deployment";
import { priceDecimals, usd } from "./format";
import type { GuardState } from "./live";

// MAX_PRICE in contracts/playground/src/lib.rs.
export const maxPriceUsd = 1000;
// The pools of the recorded run also divide a loan's value by this factor. The contract leaves it out of `would_lend`.
export const loanFactor = 0.9;
const friendbotUrl = "https://friendbot.stellar.org/";
const waitSecs = 90;
// As long as a visitor may wait for the account, and for each of the two questions before sending.
const fundSecs = 30, prepareSecs = 15;

export type FeedAnswer = { price: string; wouldLend: string };
export type GuardAnswer = { price: string | null; state: GuardState; reasons: string[]; wouldLend: string };
// USD amounts are exact decimal text. `wouldLend` is the most that a pool like the recorded ones lends for 1 tUSTRY.
export type Attack = {
  hash: string; explorerUrl: string; ledger: number; ts: number; account: string;
  attackPrice: string; nav: string; collateralFactor: number;
  singleFeed: FeedAnswer; guardWithoutNav: GuardAnswer; guardWithNav: GuardAnswer;
};
export type AttackStep = "funding" | "simulating" | "sending" | "confirming";
export type AttackProblem =
  | "price" | "friendbot-limit" | "friendbot" | "simulation" | "rejected" | "failed" | "timeout" | "expired" | "network";
// A sent transaction without an answer. Testnet cannot accept it after ledger time `until`.
export type Pending = { hash: string; account: string; until: number };

// The message is written for the visitor. `hash` is set once a transaction was sent, `pending` after a timeout.
export class AttackError extends Error {
  constructor(readonly problem: AttackProblem, message: string, readonly hash?: string, readonly pending?: Pending) {
    super(message);
    this.name = "AttackError";
  }
}

type Server = Pick<rpc.Server,
  "getAccount" | "simulateTransaction" | "sendTransaction" | "getTransaction">;
type StoredGuardAnswer = { price?: bigint | null; state: [GuardState]; reasons: number; would_lend: bigint };
type StoredOutcome = {
  attack_price: bigint; nav: bigint; collateral_factor_bps: number; timestamp: bigint;
  single_feed: { price: bigint; would_lend: bigint };
  guard_without_nav: StoredGuardAnswer; guard_with_nav: StoredGuardAnswer;
};

const rpcServer = () => new rpc.Server(deployment.rpcUrl, { timeout: 15_000 });
const failedText = "The transaction failed on testnet and changed nothing. Try again.";
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
export const attackUrl = (hash: string) => "https://stellar.expert/explorer/testnet/tx/" + hash;

// A comma counts as the decimal sign where it cannot separate thousands. "1,004" could be either.
export function parsePrice(text: string): bigint {
  const refuse = (reason: string) => new AttackError("price", reason), typed = text.trim();
  const [, whole, sign, fraction = ""] = /^(?=.*\d)(\d*)(?:([.,])(\d*))?$/.exec(typed) ?? [];
  if (/^[\d.,]*,[\d.,]*$/.test(typed) && (whole === undefined ? /\d/.test(typed) : sign === "," && fraction.length === 3 && BigInt(whole) > 0n)) {
    throw refuse("Use a point for decimals and nothing between thousands, for example 1.004.");
  }
  if (whole === undefined) throw refuse("Enter a number above 0, for example 0.50.");
  if (fraction.length > priceDecimals) throw refuse(`Enter a price with at most ${priceDecimals} decimals.`);
  const price = BigInt(whole + fraction.padEnd(priceDecimals, "0"));
  if (price < 1n || price > BigInt(maxPriceUsd) * 10n ** BigInt(priceDecimals)) {
    throw refuse(`Enter a price above 0 and up to ${maxPriceUsd} USD.`);
  }
  return price;
}

export function decodeOutcome(value: xdr.ScVal) {
  const o: StoredOutcome = native(value), lends = (amount: bigint) => usd(amount * BigInt(loanFactor * 10) / 10n);
  const guard = (a: StoredGuardAnswer): GuardAnswer => ({
    price: a.price == null ? null : usd(a.price), state: a.state[0], reasons: reasons(a.reasons), wouldLend: lends(a.would_lend),
  });
  return {
    ts: Number(o.timestamp), attackPrice: usd(o.attack_price), nav: usd(o.nav),
    collateralFactor: o.collateral_factor_bps / 10_000,
    singleFeed: { price: usd(o.single_feed.price), wouldLend: lends(o.single_feed.would_lend) },
    guardWithoutNav: guard(o.guard_without_nav), guardWithNav: guard(o.guard_with_nav),
  };
}

// Settles after `ms` at the latest, with undefined for a failure or no answer.
const within = <T>(ms: number, asked: Promise<T>) =>
  Promise.race([asked.catch(() => undefined), sleep(ms).then(() => undefined)]);

// Repeats a request that changes nothing until it is answered or the time is over.
async function insist<T>(secs: number, ask: () => Promise<T>): Promise<T | undefined> {
  const end = performance.now() + secs * 1000;
  for (let left = secs * 1000; left > 0; left = end - performance.now()) {
    const answer = await within(left, ask());
    if (answer !== undefined) return answer;
    await sleep(Math.min(1000, Math.max(0, end - performance.now())));
  }
}

// Ledger time, because the visitor's clock can be wrong. RPC tells it with every answer about a transaction,
// also one that cannot exist. getLatestLedger would add the whole ledger, a megabyte or more.
export const ledgerTime = async (server: Pick<Server, "getTransaction">) => Number((await server.getTransaction("0".repeat(64))).latestLedgerCloseTime);

// Funds the account and returns it as RPC first shows it.
async function fund(server: Server, address: string) {
  const end = performance.now() + fundSecs * 1000;
  let answer: Response;
  try {
    answer = await fetch(friendbotUrl + "?addr=" + address, { signal: AbortSignal.timeout(fundSecs * 1000) });
  } catch {
    // A browser also ends up here when a refusal carries no CORS header.
    throw new AttackError("friendbot", "Friendbot, the testnet faucet, did not answer. It may be limiting requests. Try again in a minute.");
  }
  if (answer.status === 429) {
    throw new AttackError("friendbot-limit", "Friendbot, the testnet faucet, limits how many accounts it funds. Try again in a few minutes.");
  }
  if (!answer.ok) throw new AttackError("friendbot", `Friendbot, the testnet faucet, answered with error ${answer.status}. Try again later.`);
  // RPC can be a ledger or two behind Friendbot. The SDK says "not found" for every failure of getAccount,
  // so a second question tells whether testnet answers at all.
  let answers = false;
  const account = await insist(Math.max(5, (end - performance.now()) / 1000), async () => {
    const asked = server.getAccount(address);
    asked.catch(() => {});
    void ledgerTime(server).then(() => { answers = true; }, () => { answers = false; });
    return asked;
  });
  if (account) return account;
  throw new AttackError("network", answers
    ? "Testnet does not show the new account yet. Nothing was sent. Try again."
    : "Testnet does not answer. Nothing was sent. Try again in a minute.");
}

// `account` counts its own sequence number, so it is read once and serves a second transaction too.
async function prepare(server: Server, key: Keypair, account: Account, price: bigint, before: string) {
  const silent = () => new AttackError("network", `Testnet gives no usable answer. ${before} Try again in a minute.`);
  const time = await insist(prepareSecs, () => ledgerTime(server));
  if (time === undefined) throw silent();
  const tx = new TransactionBuilder(account, {
    fee: "100000", networkPassphrase: deployment.networkPassphrase, timebounds: { minTime: 0, maxTime: time + waitSecs - 30 },
  }).addOperation(new Contract(deployment.playground.contract).call("attack", nativeToScVal(price, { type: "i128" }))).build();
  const simulated = await insist(prepareSecs, () => server.simulateTransaction(tx));
  if (!simulated) throw silent();
  if (!rpc.Api.isSimulationSuccess(simulated)) {
    const [reason] = simulated.error.split("\n");
    throw new AttackError("simulation", `The test run before sending failed, so nothing was sent. ${reason}`);
  }
  padResources(simulated.transactionData, false);
  const ready = rpc.assembleTransaction(tx, simulated).build();
  ready.sign(key);
  return { tx: ready, hash: Array.from(ready.hash(), b => b.toString(16).padStart(2, "0")).join("") };
}

// A node that has not seen the last ledger refuses with one of these. It then kept nothing,
// and the same transaction can go out again.
const behind = ["txNoAccount", "txBadSeq"];

async function send(server: Server, tx: Transaction, hash: string) {
  for (let left = 3; ; left--) {
    // After a lost answer the transaction may still be on its way, so only its hash can tell.
    const sent = await server.sendTransaction(tx).catch(() => undefined);
    const type = sent?.errorResult?.result.type;
    if (left && (sent?.status === "TRY_AGAIN_LATER" || (sent?.status === "ERROR" && type && behind.includes(type)))) await sleep(3000);
    else if (sent?.status === "TRY_AGAIN_LATER" || sent?.status === "ERROR") {
      // Testnet can refuse a repeated transaction that it already took.
      const found = await server.getTransaction(hash).catch(() => undefined);
      if (found?.status === "SUCCESS" || found?.status === "FAILED") return;
      const detail = type ? ` (${type})` : "";
      throw new AttackError("rejected", `Testnet did not accept the transaction${detail}. Try again in a minute.`, hash);
    } else return;
  }
}

async function confirm(server: Server, pending: Pending) {
  const { hash, until } = pending;
  const deadline = Date.now() + waitSecs * 1000;
  while (Date.now() < deadline) {
    await sleep(1000);
    const found = await server.getTransaction(hash).catch(() => undefined);
    if (found?.status === "SUCCESS" || found?.status === "FAILED") return found;
    if (found && found.latestLedgerCloseTime > until) break;
  }
  throw new AttackError("timeout", "Testnet did not confirm the transaction in time. The explorer shows whether it still arrived.", hash, pending);
}

const attackOf = ({ hash, account }: Pending, ledger: number, value: xdr.ScVal): Attack =>
  ({ hash, explorerUrl: attackUrl(hash), ledger, account, ...decodeOutcome(value) });

// Asks once more for a transaction that got no answer in time. Sends nothing.
export async function checkAttack(pending: Pending, server: Pick<Server, "getTransaction"> = rpcServer()): Promise<Attack> {
  const { hash, until } = pending;
  const found = await server.getTransaction(hash).catch(() => undefined);
  if (found?.status === "SUCCESS" && found.returnValue) return attackOf(pending, found.ledger, found.returnValue);
  if (found?.status === "FAILED") throw new AttackError("failed", failedText, hash);
  if (found && found.latestLedgerCloseTime > until) {
    throw new AttackError("expired", "The transaction ran out of time and never reached a ledger. Nothing changed.", hash);
  }
  throw new AttackError("timeout", "Testnet has still not confirmed the transaction.", hash, pending);
}

// One attack from a new account. The key exists only inside this call.
// `onStep` also gets the hash, from "sending" on.
export async function attackPrice(
  priceUsd: string,
  onStep: (step: AttackStep, hash?: string) => void = () => {},
  server: Server = rpcServer(),
): Promise<Attack> {
  const price = parsePrice(priceUsd);
  const key = Keypair.random();
  const account = key.publicKey();
  try {
    onStep("funding");
    const funded = await fund(server, account);
    // The day's first call also publishes the NAV, and an entry can expire after the simulation.
    // Such a transaction fails without effect, and a fresh simulation covers it.
    for (let last = false; ; last = true) {
      onStep("simulating");
      const { tx, hash } = await prepare(server, key, funded, price,
        last ? "The first transaction failed and changed nothing." : "Nothing was sent.");
      const pending = { hash, account, until: Number(tx.timeBounds!.maxTime) };
      onStep("sending", hash);
      await send(server, tx, hash);
      onStep("confirming", hash);
      const result = await confirm(server, pending);
      if (result.status === "SUCCESS" && result.returnValue) {
        return attackOf(pending, result.ledger, result.returnValue);
      }
      if (last) throw new AttackError("failed", failedText, hash);
    }
  } catch (error) {
    if (error instanceof AttackError) throw error;
    const reason = (error as { message?: string } | null)?.message ?? String(error);
    throw new AttackError("network", `Testnet did not answer as expected: ${reason}`);
  }
}
