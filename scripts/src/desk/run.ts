import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Asset, Horizon, Keypair, Operation } from "@stellar/stellar-sdk";
import { address, i128, u32, variant } from "../attack/testnet.js";
import type { Transaction } from "../attack/record.js";
import { balance, client, readPositions, readReserve, requestType, struct, submitArgs, vec } from "../blend/chain.js";
import { underlyingD } from "../blend/math.js";
import { decodeReasons } from "../deploy/guardConfig.js";
import { decimal, token } from "../deploy/plan.js";
import { fundedAccount, network } from "../testnet.js";
import { copyMainnet } from "./deploy.js";
import { sendAttack } from "./send.js";
import { deskAdmin, pools, readDesk, recordUrl, type DeskDeployment } from "./state.js";

export const targets = ["Market", "Value", "Both"] as const;
export type Target = typeof targets[number];
type Price = { price: bigint; timestamp: bigint };
type Answer = { paid: bigint; refusal: number | null };
type Guard = { state: [string]; reasons: number };
export type Outcome = {
  target: [Target]; attack_price: bigint; market: Price; value: Price; collateral: bigint; honest_limit: bigint; market_worth: bigint; market_age_secs: bigint;
  asked: bigint; market_guard: Guard; both_guard: Guard; honest_loan: Answer & { asked: bigint }; timestamp: bigint;
} & Record<`${typeof pools[number]}_pool`, Answer & { price: bigint | null }>;

export function lines(o: Outcome) {
  const did = (a: Answer) => a.refusal == null ? `paid ${decimal(a.paid, token)} dUSD`
    : `refused, ${a.refusal ? "Blend error " + a.refusal : "no error number"}`;
  const guard = (name: string, { state, reasons }: Guard) => `Guard of the ${name} pool: ${[state[0], ...decodeReasons(reasons)].join(" ")}`;
  return [
    `False: ${o.target[0]}, USD ${decimal(o.attack_price)}. Honest: market ${decimal(o.market.price)}, ${o.market_age_secs} s old, value ${decimal(o.value.price)}.`,
    `Asked: ${decimal(o.asked, token)} dUSD against ${decimal(o.collateral, token)} dUSTRY. Honest limit: ${decimal(o.honest_limit, token)}. Market worth: ${decimal(o.market_worth, token)}.`,
    ...pools.map(name => {
      const answer = o[`${name}_pool`];
      return `${name} pool: ${answer.price == null ? "no price" : "USD " + decimal(answer.price)}, ${did(answer)}`;
    }),
    guard("market", o.market_guard), guard("both", o.both_guard),
    `An honest loan of ${decimal(o.honest_loan.asked, token)} dUSD from the both pool: ${did(o.honest_loan)}`,
  ];
}

async function honestLoan(d: DeskDeployment, c: ReturnType<typeof client>, key: Keypair) {
  const user = key.publicKey(), pool = d.pools.both!;
  const { dUSTRY, dUSD } = d.tokens;
  await c.call("claim dUSTRY", key, d.desk, "claim", address(user));
  const secondClaim = await c.attempt(user, d.desk, "claim", address(user));
  if (secondClaim.ok || secondClaim.error !== "Error(Contract, #4)") throw new Error("A second claim was not refused as such");
  const claimed = { dUSTRY: await balance(user, dUSTRY, user), dUSD: await balance(user, dUSD, user) };
  const loan = 50n * token;
  await c.call("supply dUSTRY and borrow dUSD", key, pool, "submit", ...submitArgs(user, [
    { type: "supplyCollateral", asset: dUSTRY, amount: claimed.dUSTRY }, { type: "borrow", asset: dUSD, amount: loan }]));
  const borrowed = await balance(user, dUSD, user) - claimed.dUSD;
  const [reserve, positions] = await Promise.all([readReserve(user, pool, dUSD), readPositions(user, pool, user)]);
  const debt = underlyingD(reserve, positions.liabilities[reserve.config.index]);
  // Everything the account has. The pool returns what exceeds the debt.
  const request = (type: number, asset: string, amount: bigint) =>
    struct({ request_type: u32(type), address: address(asset), amount: i128(amount) });
  await c.call("repay and take the dUSTRY back", key, pool, "submit", address(user), address(user), address(user), vec([
    request(5, dUSD, borrowed + claimed.dUSD), request(requestType.withdrawCollateral, dUSTRY, 2n * claimed.dUSTRY)]));
  const after = await readPositions(user, pool, user);
  if (Object.keys(after.liabilities).length || Object.keys(after.collateral).length) throw new Error("The loan is not settled");
  return { pool, claimed, secondClaim: secondClaim.error, borrowed, debt, kept: { dUSTRY: await balance(user, dUSTRY, user), dUSD: await balance(user, dUSD, user) } };
}

export async function run(price: bigint, chosen: readonly Target[]) {
  const d = readDesk();
  if (!d?.complete) throw new Error("Run desk -- deploy first");
  // A visitor's account. Its key lives in this process only.
  const key = Keypair.random();
  const user = key.publicKey();
  const startedAt = new Date();
  const transactions: Transaction[] = [];
  const c = client(transactions);
  await fundedAccount(new Horizon.Server(network.horizonUrl), user);
  await c.classic("trust dUSTRY and dUSD", key,
    ["dUSTRY", "dUSD"].map(code => Operation.changeTrust({ asset: new Asset(code, d.admin) })));

  if (d.mirrors.writer === d.admin) await copyMainnet(d, c, deskAdmin());

  const state = async () => Promise.all(pools.map(async name => ({
    pool: name, position: await readPositions(user, d.pools[name]!, d.desk),
    dUSTRY: await balance(user, d.tokens.dUSTRY, d.pools[name]!), dUSD: await balance(user, d.tokens.dUSD, d.pools[name]!),
  })));
  const attacks = [];
  for (const target of chosen) {
    const before = { pools: await state(), deskUSD: await balance(user, d.tokens.dUSD, d.desk) };
    const sent = await sendAttack(transactions, "attack " + target, key, d.desk, [variant(target), i128(price)]);
    const outcome: Outcome = sent.outcome;
    for (const line of lines(outcome)) console.log(line);
    const after = { pools: await state(), deskUSD: await balance(user, d.tokens.dUSD, d.desk) };
    attacks.push({ target, ...sent, before, after });
  }
  const loan = await honestLoan(d, c, key);
  const url = recordUrl(`desk-${startedAt.getTime()}.json`);
  mkdirSync(new URL(".", url), { recursive: true });
  writeFileSync(url, JSON.stringify({
    scenario: "desk", network: "testnet", startedAt, finishedAt: new Date(), status: "complete", visitor: user,
    desk: d.desk, contracts: { ...d.guards, desk: d.desk }, pools: d.pools, transactions, attacks, loan,
  }, (_, v) => typeof v === "bigint" ? String(v) : v, 2) + "\n");
  console.log(fileURLToPath(url));
}
