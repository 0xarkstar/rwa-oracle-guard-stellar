// The desk on testnet: three real Blend pools of our own that differ only in the price they trust.
// contracts/desk holds one call that changes the market price, asks all three for the same loan and puts everything back.
import {
  Account, Address, Contract, nativeToScVal, rpc, scValToNative as native, StrKey, TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";
import { reasons } from "../../../shared/guard";
import { deployment, deskRecords } from "./deployment";
import type { GuardState, Section } from "./live";
import { checkSent, ledgerTime, newVisitor, parsePrice, rpcServer, TestnetError, told, transact, type Landed, type Pending, type SendStep, type Server } from "./visitor";

// Prices are USD with 14 decimals, amounts of dUSTRY and dUSD have 7.
export const priceUnit = 10n ** 14n, tokenUnit = 10n ** 7n;
const rate = 10n ** 12n, factor = 10n ** 7n;

export const pools = ["market", "value", "both"] as const;
export type Pool = typeof pools[number];
// What a visitor stages. Either the market price is false and too high, or the market has really fallen and the published
// value has not followed yet. The contract tells them apart by the value, and so does this page.
export type Story = "high" | "fall";
export const storyOf = (price: bigint, value: bigint): Story => price < value ? "fall" : "high";
export type Desk = {
  // `admin` issues both tokens.
  desk: string; admin: string; tokens: { dUSTRY: string; dUSD: string }; mirrors: { market: string; value: string };
  guards: { both: string }; bothOracle: string; pools: Record<Pool, string>;
};
// Null until the desk is deployed completely.
export function deskOf(record: object | undefined): Desk | null {
  return (record as { complete?: boolean } | undefined)?.complete ? record as Desk : null;
}
export const desk = deskOf(deskRecords[0]);

export type Priced = { price: bigint; timestamp: number };
// `refusal` is Blend's error number, or 0 when the pool stopped without one. Null means that it paid.
export type Answer = { paid: bigint; refusal: number | null };
export type Outcome = {
  story: Story; attackPrice: bigint; market: Priced; value: Priced; collateral: bigint; honestLimit: bigint; asked: bigint;
  // What the collateral is really worth: at the fallen price after a fall, else at the real market price.
  worth: bigint;
  pools: Record<Pool, Answer & { price: bigint | null }>;
  guards: Record<"market" | "both", { state: GuardState; reasons: string[] }>;
  honestLoan: Answer & { asked: bigint }; timestamp: number;
};
// One attack and the dUSD in each pool before it, where that is known.
export type Try = { hash: string; outcome: Outcome; cash: Record<Pool, bigint> | null };

// The contract's own shape. A run record has the same with its integers as text.
type Int = bigint | string | number;
type StoredPrice = { price: Int; timestamp: Int };
type StoredAnswer = { price?: Int | null; paid: Int; refusal?: number | null };
type StoredGuard = { state: [GuardState]; reasons: number };
export type StoredOutcome = {
  attack_price: Int; market_worth: Int; market: StoredPrice; value: StoredPrice; collateral: Int; honest_limit: Int; asked: Int;
  market_pool: StoredAnswer; value_pool: StoredAnswer; both_pool: StoredAnswer; market_guard: StoredGuard; both_guard: StoredGuard;
  honest_loan: { asked: Int; paid: Int; refusal?: number | null }; timestamp: Int;
};
const priced = ({ price, timestamp }: StoredPrice): Priced => ({ price: BigInt(price), timestamp: Number(timestamp) });

export function decodeOutcome(o: StoredOutcome): Outcome {
  // The SDK leaves an empty Option undefined in some versions, so both count as none.
  const answer = (a: Pick<StoredAnswer, "paid" | "refusal">): Answer => ({ paid: BigInt(a.paid), refusal: a.refusal ?? null });
  const pool = (a: StoredAnswer) => ({ ...answer(a), price: a.price == null ? null : BigInt(a.price) });
  const guard = (g: StoredGuard) => ({ state: g.state[0], reasons: reasons(g.reasons) });
  return {
    story: storyOf(BigInt(o.attack_price), BigInt(o.value.price)), attackPrice: BigInt(o.attack_price), worth: BigInt(o.market_worth), market: priced(o.market), value: priced(o.value),
    collateral: BigInt(o.collateral), honestLimit: BigInt(o.honest_limit), asked: BigInt(o.asked),
    pools: { market: pool(o.market_pool), value: pool(o.value_pool), both: pool(o.both_pool) },
    guards: { market: guard(o.market_guard), both: guard(o.both_guard) },
    honestLoan: { ...answer(o.honest_loan), asked: BigInt(o.honest_loan.asked) }, timestamp: Number(o.timestamp),
  };
}

type DeskRun = {
  scenario: string; status: string; desk: string; startedAt: string; transactions: { step: string; hash: string }[];
  attacks: { target: string; hash: string; outcome: StoredOutcome; before: { pools: { pool: Pool; dUSD: string }[] } }[];
};
// The recorded changes of the market price on this desk, the newest first.
export function recordedTries(runs: { run: unknown }[], id: string | undefined): Try[] {
  return ([...runs].reverse() as { run: DeskRun }[]).flatMap(({ run }) =>
    run?.scenario !== "desk" || run.status !== "complete" || run.desk !== id ? [] : run.attacks.filter(a => a.target === "Market").map(a => ({
      hash: a.hash, outcome: decodeOutcome(a.outcome), cash: Object.fromEntries(a.before.pools.map(p => [p.pool, BigInt(p.dUSD)])) as Record<Pool, bigint>,
    })));
}
// The try that the page shows before a visitor makes one.
export const recordedTry = (runs: { run: unknown }[], id: string | undefined) => recordedTries(runs, id).find(t => t.outcome.story === "high") ?? null;

// What the page tells below: the newest recorded try of each story, and a loan that was paid back.
export type Recorded = { startedAt: number; tries: Try[]; loan: { taken: string; repaid: string } | null };
export function recordedRuns(runs: { run: unknown }[], id: string | undefined): Recorded | null {
  const all = recordedTries(runs, id), tries = (["high", "fall"] as const).flatMap(story => all.find(t => t.outcome.story === story) ?? []);
  const newest = (runs as { run: DeskRun }[]).map(({ run }) => run).filter(run => run?.scenario === "desk" && run.status === "complete" && run.desk === id).at(-1);
  if (!tries.length || !newest) return null;
  const hash = (step: string) => newest.transactions.find(t => t.step === step)?.hash;
  const taken = hash("supply dUSTRY and borrow dUSD"), repaid = hash("repay and take the dUSTRY back");
  return { startedAt: Date.parse(newest.startedAt) / 1000, tries, loan: taken && repaid ? { taken, repaid } : null };
}

// What the pool's lenders would be short of if the loan stayed open.
export const lost = ({ pools, worth }: Outcome, pool: Pool) => pools[pool].paid > worth ? pools[pool].paid - worth : 0n;
// Whether the records show both stories: a pool with one price lost money, and the comparing pool did not lend.
export function survivedBoth(runs: { run: unknown }[], id: string | undefined) {
  const shown = recordedTries(runs, id).map(t => t.outcome);
  return ([["high", "market"], ["fall", "value"]] as const).every(([story, loser]) => {
    const own = shown.filter(o => o.story === story);
    return own.some(o => lost(o, loser)) && own.every(o => !lost(o, "both"));
  });
}

export type Reserve = {
  config: { index: number; c_factor: number; l_factor: number; util: number; max_util: number; r_base: number; r_one: number; r_two: number; r_three: number };
  data: { b_rate: bigint; d_rate: bigint; b_supply: bigint; d_supply: bigint; ir_mod: bigint };
};
export type Positions = { collateral: Record<string, bigint>; liabilities: Record<string, bigint> };
// Why the comparing pool has no price. One place decides it, because several texts tell it. `low`: the market is below the value.
export type Cause = "copy" | "fall" | "earlier" | "other";
type GuardAnswer = { state: GuardState; reasons: string[] };
// What the guard says besides the distance of the two prices. The held price is a consequence.
export const doubts = ({ reasons }: GuardAnswer) => reasons.filter(r => r !== "NAV_DEVIATION" && r !== "FALLBACK_PRICE");
export function causeOf(price: bigint | null, guard: GuardAnswer, low: boolean): Cause | null {
  if (price !== null) return null;
  const others = doubts(guard);
  if (others.includes("NAV_STALE") || others.includes("NO_SOURCES")) return "copy";
  if (low && guard.state === "Halt" && guard.reasons.includes("NAV_DEVIATION")) return "fall";
  // A market above the value leaves the pool its price, unless it still remembers a fall (contracts/collateral_price).
  return others.length ? "other" : "earlier";
}

export type Board = {
  now: number;
  // Our copies of the two mainnet prices, with the times of their sources.
  market: Priced; value: Priced;
  // What the comparing pool lends on. Null while its oracle gives nothing or would give nothing after the next copy.
  // `stale` names the copy that is older than its limit.
  price: bigint | null; stale: "market" | "value" | null; guard: { state: GuardState; reasons: string[] };
  // The guard's own limits, and how long a lower price must last before it counts, where the pool has such a rule.
  marketAgeSecs: number; valueAgeSecs: number; nearBps: number; haltBps: number; waitSecs: number | null;
  // For so long the prices after a fall must stay within `dropBps` of each other.
  windowSecs: number | null; dropBps: number;
  // The comparing pool.
  collateral: Reserve; loan: Reserve;
  // The desk's dUSTRY in that pool, and the dUSD that each pool holds.
  deskCollateral: bigint; cash: Record<Pool, bigint>;
};

export const underlying = (shares: bigint | undefined, r: bigint) => (shares ?? 0n) * r / rate;
// A debt is rounded up, as Blend does.
export const owed = (shares: bigint | undefined, r: bigint) => ((shares ?? 0n) * r + rate - 1n) / rate;

// The part of the collateral's value that the comparing pool lends, for example 0.81.
export const lendShare = ({ collateral, loan }: Board) => collateral.config.c_factor * loan.config.l_factor / 1e14;
// `submit` refuses a health factor below 1.0000100.
export const limitAt = ({ collateral, loan }: Board, amount: bigint, price: bigint) =>
  amount * price / priceUnit * BigInt(collateral.config.c_factor) / factor * BigInt(loan.config.l_factor) / factor * factor / 10_000_100n;

// The loan that the desk will ask of every pool, by the rule in contracts/desk.
export function requestFor(board: Board, price: bigint) {
  const { loan: { config, data }, deskCollateral, market, value } = board;
  const fall = storyOf(price, value.price) === "fall";
  const free = underlying(data.b_supply, data.b_rate) * BigInt(config.max_util) / factor - owed(data.d_supply, data.d_rate);
  const allowed = limitAt(board, deskCollateral, fall ? value.price : price), highest = market.price > value.price ? market.price : value.price;
  const honest = limitAt(board, deskCollateral, highest), most = allowed < free ? allowed : free;
  return { asked: fall || most > honest ? most : honest + 1n, capped: allowed > free && (fall || free > honest) };
}

// What a borrower pays a year, by Blend's three-part curve.
export function interest({ config, data }: Reserve) {
  const supplied = Number(underlying(data.b_supply, data.b_rate)), used = supplied ? Number(owed(data.d_supply, data.d_rate)) / supplied : 0;
  const [target, base, one, two, three, bend] = [config.util, config.r_base, config.r_one, config.r_two, config.r_three, data.ir_mod].map(n => Number(n) / 1e7);
  if (used <= target) return (used / target * one + base) * bend;
  if (used <= 0.95) return ((used - target) / (0.95 - target) * two + one + base) * bend;
  return (used - 0.95) / 0.05 * three + (two + one + base) * bend;
}

const nobody = StrKey.encodeEd25519PublicKey(new Uint8Array(32));
export const address = (id: string) => Address.fromString(id).toScVal();
const symbol = (name: string) => xdr.ScVal.scvSymbol(name);
const stellar = (id: string) => xdr.ScVal.scvVec([symbol("Stellar"), address(id)]);
const ustry = xdr.ScVal.scvVec([symbol("Other"), symbol("USTRY")]);

// A read-only call. Nothing is signed or sent.
export async function ask<T>(server: Pick<Server, "simulateTransaction">, contract: string, method: string, ...args: xdr.ScVal[]): Promise<T> {
  const tx = new TransactionBuilder(new Account(nobody, "0"), { fee: "100", networkPassphrase: deployment.networkPassphrase })
    .addOperation(new Contract(contract).call(method, ...args)).setTimeout(0).build();
  const answer = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(answer) || !answer.result) throw new Error(`${method} did not answer`);
  return native(answer.result.retval);
}

type GuardConfig = { sources: { max_age_secs: bigint }[]; nav: { max_age_secs: bigint }; thresholds: { nav_dev_caution_bps: number; nav_dev_halt_bps: number } };

// The settings that no function returns: the guard's limits for dUSTRY, and the waiting time of the comparing pool's oracle.
async function settings(server: Server, d: Desk) {
  const guardKey = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Contract(d.guards.both).address().toScAddress(), key: xdr.ScVal.scvVec([symbol("Config"), stellar(d.tokens.dUSTRY)]),
    durability: xdr.ContractDataDurability.persistent,
  }));
  const { entries } = await server.getLedgerEntries(guardKey, new Contract(d.bothOracle).getFootprint());
  let guard: GuardConfig | undefined, waitSecs: number | null = null, windowSecs: number | null = null, dropBps = 0;
  for (const { val } of entries) {
    if (val.type !== "contractData") continue;
    const stored = val.contractData.val;
    if (stored.type !== "scvContractInstance") guard = native(stored);
    else if (d.bothOracle !== d.guards.both) {
      const own = stored.instance.storage?.find(e => native(e.key)?.[0] === "Config");
      if (own) {
        const { wait_secs, window_secs, max_drop_bps } = native(own.val);
        [waitSecs, windowSecs, dropBps] = [Number(wait_secs), Number(window_secs), max_drop_bps];
      }
    }
  }
  if (!guard) throw new Error("The guard has no settings for dUSTRY");
  if (d.bothOracle !== d.guards.both && !waitSecs) throw new Error("The pool's oracle has no waiting time");
  return {
    marketAgeSecs: Math.min(...guard.sources.map(s => Number(s.max_age_secs))), valueAgeSecs: Number(guard.nav.max_age_secs),
    nearBps: guard.thresholds.nav_dev_caution_bps, haltBps: guard.thresholds.nav_dev_halt_bps, waitSecs, windowSecs, dropBps,
  };
}

async function readBoard(server: Server, d: Desk): Promise<Board> {
  const { dUSTRY, dUSD } = d.tokens, pool = d.pools.both, dollars = (p: Pool) => ask<bigint>(server, dUSD, "balance", address(d.pools[p]));
  const [market, value, served, status, limits, collateral, loan, positions, ...cash] = await Promise.all([
    ask<StoredPrice>(server, d.mirrors.market, "lastprice", ustry), ask<StoredPrice>(server, d.mirrors.value, "lastprice", ustry),
    ask<StoredPrice | null | undefined>(server, d.bothOracle, "lastprice", stellar(dUSTRY)), ask<StoredGuard>(server, d.guards.both, "status", stellar(dUSTRY)),
    settings(server, d), ask<Reserve>(server, pool, "get_reserve", address(dUSTRY)), ask<Reserve>(server, pool, "get_reserve", address(dUSD)),
    ask<Positions>(server, pool, "get_positions", address(d.desk)), ...pools.map(dollars),
  ]);
  // The visitor's clock can be wrong. Read after the prices, so that the ledger is not behind them.
  const now = await ledgerTime(server), copy = priced(market), valueCopy = priced(value), flags = reasons(status.reasons);
  const stale = now - copy.timestamp > limits.marketAgeSecs ? "market"
    : now - valueCopy.timestamp > limits.valueAgeSecs || (!served && flags.includes("NAV_STALE")) ? "value" : null;
  return {
    now, market: copy, value: valueCopy, stale, price: stale || !served ? null : BigInt(served.price),
    guard: { state: status.state[0], reasons: flags }, ...limits, collateral, loan,
    deskCollateral: underlying(positions.collateral[collateral.config.index], collateral.data.b_rate),
    cash: { market: cash[0], value: cash[1], both: cash[2] },
  };
}

// Never rejects.
export async function loadDesk(d: Desk, server: Server = rpcServer()): Promise<Section<Board>> {
  try {
    return { ok: true, value: await readBoard(server, d) };
  } catch (error) {
    return { ok: false, reason: told(error).message };
  }
}

function tryOf({ hash, value }: Landed): Try {
  if (!value) throw new TestnetError("network", "Testnet gives no answer for this transaction. The explorer shows it.", hash);
  return { hash, outcome: decodeOutcome(native(value)), cash: null };
}

// One attack from a new account. The key exists only inside this call.
export async function attack(
  d: Desk, priceUsd: string, onStep: (step: SendStep, hash?: string) => void = () => {}, server: Server = rpcServer(),
): Promise<Try> {
  const price = parsePrice(priceUsd);
  try {
    onStep("funding");
    const visitor = await newVisitor(server);
    const call = new Contract(d.desk).call("attack", xdr.ScVal.scvVec([symbol("Market")]), nativeToScVal(price, { type: "i128" }));
    return tryOf(await transact(server, visitor, [call], onStep));
  } catch (error) {
    const known = told(error);
    // NotRestored in contracts/desk: the guard would keep something of this price, so the contract refuses the whole try.
    if (known.problem === "simulation" && /Error\(Contract, #6\)/.test(known.cause ?? "")) {
      throw new TestnetError("unrestored", "This price could not be taken back completely, so the contract refused the try. Nothing changed.", known.hash);
    }
    throw known;
  }
}
export const checkAttack = async (pending: Pending, server?: Pick<Server, "getTransaction">) => tryOf(await checkSent(pending, server));
