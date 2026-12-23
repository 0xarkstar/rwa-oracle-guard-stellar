// Transactions of a visitor without a wallet: a throwaway testnet account, funding, sending and late answers.
import { type Account, Keypair, rpc, TransactionBuilder, type Transaction, xdr } from "@stellar/stellar-sdk";
import { allowNextCheckpoints } from "../../../shared/checkpoints";
import { padResources } from "../../../shared/soroban";
import { deployment } from "./deployment";
import { priceDecimals } from "./format";

// MAX_PRICE in contracts/desk/src/lib.rs.
export const maxPriceUsd = 1000;
const friendbotUrl = "https://friendbot.stellar.org/";
const waitSecs = 90;
// As long as a visitor may wait for the account, and for each of the two questions before sending.
const fundSecs = 30, prepareSecs = 15;

export type SendStep = "funding" | "simulating" | "sending" | "confirming";
export type Problem =
  | "price" | "friendbot-limit" | "friendbot" | "simulation" | "rejected" | "failed" | "timeout" | "expired" | "network" | "unrestored";
// A sent transaction without an answer. Testnet cannot accept it after ledger time `until`.
export type Pending = { hash: string; account: string; until: number };

// The message is written for the visitor. `hash` is set once a transaction was sent, `pending` after a timeout.
export class TestnetError extends Error {
  constructor(readonly problem: Problem, message: string, readonly hash?: string, readonly pending?: Pending, readonly cause?: string) {
    super(message);
    this.name = "TestnetError";
  }
}

export type Server = Pick<rpc.Server,
  "getAccount" | "getLedgerEntries" | "simulateTransaction" | "sendTransaction" | "getTransaction">;
// The key lives in this object only.
export type Visitor = {
  key: Keypair; account: Account;
  // The sequence number of the last transaction that reached a ledger. A node can be behind it.
  landed: bigint;
};
export type Landed = { hash: string; ledger: number; account: string; value?: xdr.ScVal };

export const rpcServer = () => new rpc.Server(deployment.rpcUrl, { timeout: 15_000 });
export const failedText = "The transaction failed on testnet and changed nothing. Try again.";
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

// A comma counts as the decimal sign where it cannot separate thousands. "1,004" could be either.
export function parsePrice(text: string): bigint {
  const refuse = (reason: string) => new TestnetError("price", reason), typed = text.trim();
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

// Settles after `ms` at the latest, with undefined for a failure or no answer.
const within = <T>(ms: number, asked: Promise<T>) =>
  Promise.race([asked.catch(() => undefined), sleep(ms).then(() => undefined)]);

// Repeats a request that changes nothing until it is answered or the time is over.
export async function insist<T>(secs: number, ask: () => Promise<T>): Promise<T | undefined> {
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
    throw new TestnetError("friendbot", "Friendbot, the testnet faucet, did not answer. It may be limiting requests. Try again in a minute.");
  }
  if (answer.status === 429) {
    throw new TestnetError("friendbot-limit", "Friendbot, the testnet faucet, limits how many accounts it funds. Try again in a few minutes.");
  }
  if (!answer.ok) throw new TestnetError("friendbot", `Friendbot, the testnet faucet, answered with error ${answer.status}. Try again later.`);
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
  throw answers ? new TestnetError("friendbot", "Testnet does not show the new account yet. Nothing was sent. Try again.")
    : new TestnetError("network", "Testnet does not answer. Nothing was sent. Try again in a minute.");
}

// `account` counts its own sequence number, so it is read once and serves a second transaction too.
async function prepare(server: Server, { key, account }: Visitor, operations: xdr.Operation[], failed?: string) {
  // `failed` is a first transaction of the same action that reached a ledger without effect.
  const before = failed ? "The first transaction failed and changed nothing." : "Nothing was sent.";
  const silent = () => new TestnetError("network", `Testnet gives no usable answer. ${before} Try again in a minute.`, failed);
  const time = await insist(prepareSecs, () => ledgerTime(server));
  if (time === undefined) throw silent();
  const builder = new TransactionBuilder(account, {
    fee: "100000", networkPassphrase: deployment.networkPassphrase, timebounds: { minTime: 0, maxTime: time + waitSecs - 30 },
  });
  for (const operation of operations) builder.addOperation(operation);
  let tx = builder.build();
  if (tx.operations[0].type === "invokeHostFunction") {
    const simulated = await insist(prepareSecs, () => server.simulateTransaction(tx));
    if (!simulated) throw silent();
    if (!rpc.Api.isSimulationSuccess(simulated)) {
      const [reason] = simulated.error.split("\n");
      throw new TestnetError("simulation", `The test run before sending failed. ${before} ${reason}`, failed, undefined, reason);
    }
    // Another visitor's transaction can come between the test run and this one.
    allowNextCheckpoints(simulated.transactionData, xdr);
    padResources(simulated.transactionData, false);
    tx = rpc.assembleTransaction(tx, simulated).build();
  }
  tx.sign(key);
  return { tx, hash: Array.from(tx.hash(), b => b.toString(16).padStart(2, "0")).join("") };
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
      // Without an answer nobody knows, and confirm() goes on asking.
      if (found?.status !== "NOT_FOUND") return;
      const detail = type ? ` (${type})` : "";
      throw new TestnetError("rejected", `Testnet did not accept the transaction${detail}. Try again in a minute.`, hash);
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
  throw new TestnetError("timeout", "Testnet did not confirm the transaction in time. The explorer shows whether it still arrived.", hash, pending);
}

// Asks once more for a transaction that got no answer in time. Sends nothing.
export async function checkSent(pending: Pending, server: Pick<Server, "getTransaction"> = rpcServer()): Promise<Landed> {
  const { hash, account, until } = pending;
  const found = await server.getTransaction(hash).catch(() => undefined);
  if (found?.status === "SUCCESS") return { hash, account, ledger: found.ledger, value: found.returnValue };
  if (found?.status === "FAILED") throw new TestnetError("failed", failedText, hash);
  if (found && found.latestLedgerCloseTime > until) {
    throw new TestnetError("expired", "The transaction ran out of time and never reached a ledger. Nothing changed.", hash);
  }
  throw new TestnetError("timeout", "Testnet has still not confirmed the transaction.", hash, pending);
}

export async function newVisitor(server: Server): Promise<Visitor> {
  const key = Keypair.random();
  return { key, account: await fund(server, key.publicKey()), landed: 0n };
}

// Reads the account again before another action, because a transaction without an answer may have used its number.
export async function returning(server: Server, visitor: Visitor) {
  const account = await insist(prepareSecs, () => server.getAccount(visitor.key.publicKey()));
  if (!account) throw new TestnetError("network", "Testnet does not answer. Nothing was sent. Try again in a minute.");
  while (BigInt(account.sequenceNumber()) < visitor.landed) account.incrementSequenceNumber();
  visitor.account = account;
}

// Sends one transaction and waits for its ledger. `onStep` also gets the hash, from "sending" on.
export async function transact(
  server: Server, visitor: Visitor, operations: xdr.Operation[], onStep: (step: SendStep, hash?: string) => void = () => {},
): Promise<Landed> {
  const account = visitor.key.publicKey();
  // A call can also have to publish a new round, and an entry can expire after the simulation.
  // Such a transaction fails without effect, and a fresh simulation covers it.
  for (let failed: string | undefined; ;) {
    onStep("simulating");
    const { tx, hash } = await prepare(server, visitor, operations, failed);
    onStep("sending", hash);
    await send(server, tx, hash);
    onStep("confirming", hash);
    const result = await confirm(server, { hash, account, until: Number(tx.timeBounds!.maxTime) });
    visitor.landed = BigInt(tx.sequence);
    if (result.status === "SUCCESS") return { hash, account, ledger: result.ledger, value: result.returnValue };
    if (failed) throw new TestnetError("failed", failedText, hash);
    failed = hash;
  }
}

// Whatever goes wrong reaches the page as a TestnetError.
export function told(error: unknown) {
  if (error instanceof TestnetError) return error;
  const reason = (error as { message?: string } | null)?.message ?? String(error);
  return new TestnetError("network", `Testnet did not answer as expected: ${reason}`);
}
