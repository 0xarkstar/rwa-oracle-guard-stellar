import { timed, view } from "./blendReplay";
import { assetCode } from "./deployment";
import { decimal, token, usd } from "./format";
import type { GuardState } from "./live";
import type { Lane, Replay, Step } from "./replay";
import type { GuardReport, Run } from "./runs";

export const poolKeys = ["oneFeed", "severalFeeds", "withNav"] as const;
export type PoolKey = typeof poolKeys[number];
type GuardKey = "severalFeeds" | "withNav";

// What one pool's oracle served when the loan was requested, and what became of the pool's CETES.
export type PoolAnswer = { price: string | null; state: GuardState | null; before: string; after: string; tx: string };
export type ThreePools = {
  attackPrice: string; nav: string; requested: string; collateral: string;
  pools: Record<PoolKey, PoolAnswer>; honest: { amount: string; tx: string };
  sweep: { tUSTRY: string; tUSDC: string }; trade: { tUSTRY: string; tUSDC: string }; haltPercent: string;
  // The last 24 hours as the guards had them, and the least that their thin-market check accepts.
  market: { volume: string; trades: number; leastVolume: string; leastTrades: number };
};
export type NavReplay = Replay & { scenario: "blend-nav"; three: ThreePools };
export const isNavReplay = (r: Replay): r is NavReplay => r.scenario === "blend-nav";

type Quote = { price: string } | null;
type Pool = {
  attacker: { collateral: Record<string, string> }; lender: { supply: Record<string, string> };
  reserves: Record<"tUSTRY" | "CETES", { config: unknown }>; held: { tUSTRY: string; CETES: string };
};
type NavRun = Omit<Run, "reactions" | "observations"> & {
  cleanupErrors: string[];
  settings: { ownTrade: { tUSTRY: string; tUSDC: string } };
  guards: Record<"before" | "during" | "restored", Record<GuardKey, GuardReport & { sources_fresh: number }>>;
  positions: { before: Record<PoolKey, Pool> };
  reactions: {
    "withNav.borrow": { error: string; transaction: { hash: string; confirmed: boolean; trace: { call?: string; returned?: unknown; error?: string }[] } };
  };
  observations: {
    guards: { differences: { tUSTRY: string[] }; withNav: { thresholds: { nav_dev_halt_bps: number; min_volume_24h_usd: string; min_trades_24h: number } } };
    wallets: Record<"start" | "swept", { tUSTRY: string }[]>;
    reporter: { price: string; snapshot: { volume_24h_usd: string; trades_24h: number } }; pricesDuringAttack: Record<PoolKey, { tUSTRY: Quote }>;
    horizon?: { absent?: string[] };
  };
  result: { capital: { asks: string } };
  summary?: {
    nav: string; attackPrice: string; marketHours: { open: boolean }; deviations: string[];
    pools: {
      key: PoolKey; priceServed: string | null;
      loan: { requestedCETES: string; status: string; transaction: string } | null; CETES: { before: string; after: string | null };
    }[];
    honestLoan: { pool: string; CETES: string; transaction: string } | null;
  };
};

function must(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}
// For display only: amounts with at most two decimals, "5.0000013" as "5", and prices as "10.00". The checks use the exact text.
function amount(text: string, least = Number.MIN_VALUE) {
  must(Number(text) >= least, "The record has no amount where the story needs one");
  return String(Number(Number(text).toFixed(2)));
}
const priced = (text: string) => text.replace(/(\.\d\d\d*?)0+$/, "$1");

const poolNames: Record<PoolKey, string> = {
  oneFeed: "pool with one feed", severalFeeds: "pool with several feeds", withNav: "pool with the issuer's value",
};
const guardNames: Record<GuardKey, string> = { severalFeeds: "Guard without the issuer's value", withNav: "Guard with the issuer's value" };

// Everything the first screen claims. A record that says otherwise is not shown as this story.
function threePools(run: NavRun): ThreePools {
  const { summary, guards, observations: seen, transactions } = run;
  must(run.status === "complete" && !run.cleanupErrors.length, "The run is " + run.status);
  must(summary?.honestLoan && summary.pools.every(p => p.loan && p.CETES.after !== null), "The record stops before the end");
  must(!summary.deviations.length, "The run went another way: " + summary.deviations.join(", "));
  must(summary.marketHours.open, "The loans were requested outside the market hours");
  must(seen.guards.differences.tUSTRY.join() === "nav", "The two guards differ in more than the issuer's value");

  const { attackPrice, nav, honestLoan } = summary, { during, restored } = guards;
  must(Number(attackPrice) > Number(nav), "The attack price is not above the issuer's value");
  must([seen.reporter.price, during.severalFeeds.median, during.withNav.median].every(p => p && usd(p) === priced(attackPrice)) &&
    during.severalFeeds.sources_fresh === 2 && during.withNav.sources_fresh === 2, "The feeds did not both carry the attack price");
  must(during.withNav.nav_usd && usd(during.withNav.nav_usd) === priced(nav), "The guard did not hold the issuer's value");
  must(during.severalFeeds.state === "Normal" && !during.severalFeeds.reasonNames.length, "The guard without the issuer's value raised a flag");
  // The headline says "only", so another cause of the halt ends the story too.
  must(during.withNav.state === "Halt" && during.withNav.reasonNames.filter(r => r !== "FALLBACK_PRICE").join() === "NAV_DEVIATION",
    "The guard with the issuer's value did not halt on that value alone");
  must(Object.values(restored).every(r => r.state === "Normal" && usd(r.price) === priced(nav)), "The guards did not return to normal");

  const terms = (pool: Pool) => JSON.stringify([pool.attacker, pool.lender, pool.held, pool.reserves.tUSTRY.config, pool.reserves.CETES.config]);
  const { before } = run.positions;
  must(poolKeys.every(key => terms(before[key]) === terms(before.oneFeed)), "The pools did not start equal");
  const requested = summary.pools[0].loan!.requestedCETES;
  const pools = Object.fromEntries(poolKeys.map((key, i) => {
    const { key: found, loan, priceServed, CETES } = summary.pools[i], refuses = key === "withNav";
    const name = poolNames[key], served = seen.pricesDuringAttack[key].tUSTRY;
    must(found === key && loan!.requestedCETES === requested, "The pools did not get the same request");
    must(loan!.status === (refuses ? "Refused" : "Borrowed"), `The ${name} answered ${loan!.status}`);
    must(transactions.some(t => t.step === "attacker requests loan " + key && t.hash === loan!.transaction), `The ${name} has no loan request`);
    must(priceServed === (refuses ? null : attackPrice) && (served && usd(served.price)) === (priceServed && priced(priceServed)),
      `The ${name} read another price`);
    must((Number(CETES.before) - Number(CETES.after)).toFixed(7) === (refuses ? 0 : Number(requested)).toFixed(7), `The ${name} holds another amount than the loan leaves`);
    return [key, {
      price: priceServed && priced(priceServed), state: key === "oneFeed" ? null : during[key].state as GuardState,
      before: amount(CETES.before), after: amount(CETES.after!, 0), tx: loan!.transaction,
    }];
  })) as Record<PoolKey, PoolAnswer>;

  const { error, transaction: { hash, confirmed, trace } } = run.reactions["withNav.borrow"];
  const price = trace.find(t => t.call === "lastprice" && "returned" in t);
  must(confirmed && hash === pools.withNav.tx && price?.returned === null && trace.find(t => t.error)?.error === error, "The refusal has no confirmed cause");
  must(honestLoan.pool === "withNav", "The honest loan came from another pool");

  const { start: [first], swept: [after] } = seen.wallets, { ownTrade } = run.settings;
  const { thresholds } = seen.guards.withNav, { snapshot } = seen.reporter;
  return {
    attackPrice: priced(attackPrice), nav: priced(nav), requested: amount(requested), pools,
    collateral: amount(token(before.oneFeed.attacker.collateral[0])), honest: { amount: amount(honestLoan.CETES), tx: honestLoan.transaction },
    sweep: { tUSTRY: token(BigInt(after.tUSTRY) - BigInt(first.tUSTRY)), tUSDC: amount(run.result.capital.asks) },
    trade: { tUSTRY: token(ownTrade.tUSTRY), tUSDC: token(ownTrade.tUSDC) },
    haltPercent: decimal(String(thresholds.nav_dev_halt_bps), 2),
    market: {
      volume: amount(usd(snapshot.volume_24h_usd)), trades: snapshot.trades_24h,
      leastVolume: amount(usd(thresholds.min_volume_24h_usd)), leastTrades: thresholds.min_trades_24h,
    },
  };
}

function describe(step: string, three: ThreePools): { title: string; lane: Lane } | undefined {
  const [, stage, name] = /^(setup |cleanup |reporter )?(.+)$/.exec(step)!;
  const guard = /^(post_snapshot|refresh|refresh CETES) (severalFeeds|withNav)$/.exec(name);
  if (guard) {
    const [, action, key] = guard, who = guardNames[key as GuardKey];
    return { title: `${who} ${action === "refresh CETES" ? "stores a CETES round" : action === "refresh" ? "stores a round" : "gets the market report"}`, lane: "guard" };
  }
  const pool = /^(attacker supplies tUSTRY|attacker requests loan|attacker withdraws tUSTRY) (oneFeed|severalFeeds|withNav)$/.exec(name);
  if (pool) {
    const [, action, key] = pool, what = poolNames[key as PoolKey];
    return {
      title: action.startsWith("attacker supplies") ? `Attacker puts collateral in the ${what}`
        : action.startsWith("attacker withdraws") ? `Attacker takes back the collateral from the ${what}`
        : `Attacker requests ${three.requested} CETES from the ${what}`, lane: "attacker",
    };
  }
  const price = stage === "reporter " ? three.attackPrice : three.nav;
  switch (name) {
    case "sdexFeed": case "sdexFeed set_sep": return { title: `First mock feed set to ${price}`, lane: stage === "reporter " ? "attacker" : "guard" };
    case "secondaryFeed": case "secondaryFeed set_sep": return { title: `Second mock feed set to ${price}`, lane: stage === "reporter " ? "attacker" : "guard" };
    case "guard without NAV publish_nav CETES": return { title: "Guard without the issuer's value gets the CETES value", lane: "guard" };
    case "sdexFeed CETES": return { title: "First mock feed gets the guard's CETES price", lane: "guard" };
    case "NAV navPublisher": return { title: "First publisher votes on the issuer's value", lane: "guard" };
    case "NAV navPublisher2": return { title: "Second publisher votes on the issuer's value", lane: "guard" };
    case "renew demo trades": return { title: "Our demo accounts trade tUSTRY", lane: "guard" };
    case "maker posts its asks again": return { title: "Our market maker offers tUSTRY again", lane: "guard" };
    case "attacker cancels the offer": return { title: "Attacker cancels an open offer", lane: "attacker" };
    case "attacker buys out the asks": return { title: "Attacker buys every offer", lane: "attacker" };
    case "attacker offers tUSTRY": return { title: "Attacker offers a little tUSTRY on the empty side of the book", lane: "attacker" };
    case "second attacker account buys": return { title: "A second attacker account buys it", lane: "attacker" };
    case "honest borrow withNav": return { title: "Pool with the issuer's value makes an honest loan", lane: "guard" };
  }
}

export function navReplay(path: string, record: Run): NavReplay {
  const run = record as unknown as NavRun, three = threePools(run);
  const startedAt = Math.floor(Date.parse(run.startedAt) / 1000);
  if (Number.isNaN(startedAt)) throw new Error("Invalid time: " + run.startedAt);
  const lost = new Set(run.observations.horizon?.absent);
  const lastAt = (step: string) => run.transactions.findLastIndex(t => t.step === step), answered = Math.max(...poolKeys.map(key => lastAt("attacker requests loan " + key)));
  let phase: Step["phase"] = "setup";
  const steps = run.transactions.flatMap(({ step, hash }, i): Step[] => {
    // A hash is saved before it is sent. The run lists the steps with one that reached no ledger.
    let time;
    try { time = timed(hash); } catch (error) {
      if (lost.has(step)) return [];
      throw error;
    }
    if (step === "attacker buys out the asks") phase = "run";
    else if (step.startsWith("cleanup ")) phase = "cleanup";
    const told = describe(step, three);
    // A step without words keeps its name. During the attack it could have changed the answers.
    must(told || phase !== "run" || i > answered, "Unknown run step: " + step);
    const { title, lane } = told ?? { title: step, lane: "guard" };
    const { failed, ...when } = time, repeated = failed && i < lastAt(step) ? ", failed and sent again" : "";
    return [{ ...when, name: step, title: title + repeated, lane, phase, facts: {}, guard: null }];
  });
  const at = (step: string) => {
    const found = steps.findLast(s => s.name === step);
    must(found, "The record has no step " + step);
    return found.ts;
  };
  const loans = poolKeys.map(key => at("attacker requests loan " + key));
  const restored = steps.filter(s => s.phase === "cleanup").map(s => s.ts);
  must(Math.max(at("reporter sdexFeed"), at("reporter secondaryFeed")) <= Math.min(...loans) && Math.max(...loans) <= Math.min(...restored),
    "The loans were not requested while both feeds carried the attack price");
  const { before, during, restored: after } = run.guards;
  return {
    scenario: "blend-nav", path, startedAt, asset: assetCode(run.asset), steps, record, three,
    outcome: {
      summary: `The pool with one feed and the pool with several feeds each lent ${three.requested} CETES at a price of ${three.attackPrice}. ` +
        `The guard with the issuer's value of ${three.nav} gave no price, and its pool refused the same request.`,
      guard: { before: view(before.withNav), live: null, during: view(during.withNav), restored: view(after.withNav) },
      naive: null, guarded: null, claim: null, challenges: [],
    },
  };
}
