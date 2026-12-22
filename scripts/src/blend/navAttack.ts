import { mkdirSync, writeFileSync } from "node:fs";
import { NotFoundError, type xdr } from "@stellar/stellar-sdk";
import { readMarket } from "../../../agent/src/market.js";
import { agentWindowSecs, guardReport, marketOpen, type GuardReportValue } from "../attack/plan.js";
import { json, recordPath, type Run } from "../attack/record.js";
import { waitQuietMarket, type Ctx } from "../attack/replay.js";
import { address, connect, priceArg, snapshotArg, u32 } from "../attack/testnet.js";
import { loadDeployment, scale } from "../deploy/plan.js";
import { server } from "../deploy/rpc.js";
import { loadBlendKeys } from "../testnet.js";
import { poolState, simulated } from "./attack.js";
import { balance, client, submitArgs } from "./chain.js";
import { ask, asksOf, buy, capital, sweepCost, type Ask } from "./market.js";
import { borrowable, breakEven } from "./math.js";
import { compareGuards, copyCetesNav, stellarAsset } from "./navGuard.js";
import { navPools, sessionError, type NavPool } from "./navPlan.js";
import { knownAsks, notRestored, patient, restore, restoreCommand } from "./navRestore.js";
import { accountsText, answered, attackPriceOf, failures, feedsText, navSummary, type Loan } from "./navResult.js";
import type { WithNav } from "./navSetup.js";
import {
  attackCollateral, honestCollateral, honestLoan, lenderDeposit, ownTrade, poolSettings, probeLoan, reserveSettings,
} from "./plan.js";
import { confirmCause } from "./refusal.js";
import { outcome, type Wallet } from "./result.js";

type Price = { price: bigint; timestamp: bigint } | null;
type PoolState = Awaited<ReturnType<typeof poolState>>;
type Report = ReturnType<typeof guardReport>;
type Guards = Record<"severalFeeds" | "withNav", Report>;
type NavRun = Run & {
  scenario: "blend-nav"; pools: Record<NavPool, string>; accounts: Record<string, string>; settings: object;
  oracles: Record<NavPool, string>; guards: Partial<Record<"before" | "during" | "restored", Guards>>;
  positions: { before?: Record<NavPool, PoolState>; after?: Record<NavPool, PoolState> };
  result?: ReturnType<typeof outcome<NavPool>> & { capital: ReturnType<typeof capital> };
  summary?: ReturnType<typeof navSummary>;
};
const text = (error: unknown) => error instanceof Error ? error.message : JSON.stringify(error);
const each = async <T>(task: (name: NavPool) => Promise<T>) =>
  Object.fromEntries(await Promise.all(navPools.map(async name => [name, await task(name)]))) as Record<NavPool, T>;

export async function navAttack() {
  const d: WithNav = loadDeployment();
  const { blend, blendNav, contracts } = d;
  if (!contracts || !blend || !blendNav?.pools || blendNav.pending) throw new Error("Run blend -- nav-setup first");
  const pools = blendNav.pools;
  const { blendAttacker, blendAttacker2, blendBorrower, blendLender } = loadBlendKeys();
  const ids = {
    attacker: blendAttacker.publicKey(), attacker2: blendAttacker2.publicKey(),
    lender: blendLender.publicKey(), borrower: blendBorrower.publicKey(),
  };
  const oracles: Record<NavPool, string> = {
    oneFeed: contracts.sdexFeed, severalFeeds: blendNav.guardWithoutNav, withNav: contracts.guard,
  };
  const run: NavRun = {
    scenario: "blend-nav", network: "testnet", startedAt: new Date().toISOString(), asset: blend.collateral,
    contracts: { ...contracts, guardWithoutNav: blendNav.guardWithoutNav, blendPoolFactory: blend.poolFactory, blendBackstop: blend.backstop },
    pools, oracles, accounts: ids,
    settings: {
      pool: poolSettings, reserves: { tUSTRY: reserveSettings.collateral, CETES: reserveSettings.borrowable },
      lenderDeposit, attackCollateral, ownTrade,
      accounts: accountsText, feeds: feedsText,
    },
    transactions: [], watcher: [], challenges: [], guard: {}, guards: {}, reactions: {}, positions: {}, observations: {},
    status: "incomplete", step: "start", cleanupErrors: [],
  };
  const c = connect(run, d);
  patient(c);
  const settings = await compareGuards(oracles.withNav, oracles.severalFeeds, { tUSTRY: blend.collateral, CETES: blend.borrowable });
  // Checked before the first transaction. A refused start leaves no record.
  const { schedule } = settings.withoutNav;
  const closed = sessionError(schedule, await c.now());
  if (closed) throw new Error(closed);
  run.observations.guards = settings;

  const ctx: Ctx = { c, record: run, watch: { start: 0 }, d };
  const b = client(run.transactions, c.step);
  const keys = c.keys!;
  const issuer = c.pub.issuer;
  const loanAsset = blend.borrowable;
  const cetes = stellarAsset(loanAsset);
  const guards = ["severalFeeds", "withNav"] as const;

  const quote = async (id: string, asset: xdr.ScVal) => (await c.query(id, "lastprice", asset) ?? null) as Price;
  const prices = () => each(async name => ({ tUSTRY: await quote(oracles[name], c.asset), CETES: await quote(oracles[name], cetes) }));
  const states = () => each(name => poolState(ids.attacker, pools[name], blend, ids));
  const reports = async () => Object.fromEntries(await Promise.all(guards.map(async name =>
    [name, guardReport(await c.query(oracles[name], "status", c.asset) as GuardReportValue)]))) as Guards;
  const wallets: Record<string, Wallet[]> = {};
  run.observations.wallets = wallets;
  // The first attacker account, then the second, which has no CETES trustline.
  const readWallets = async (stage: string) => wallets[stage] = await Promise.all([ids.attacker, ids.attacker2].map(async id => ({
    tUSTRY: await balance(ids.attacker, blend.collateral, id), tUSDC: await balance(ids.attacker, d.assets.tUSDC.sacId, id),
    CETES: id === ids.attacker ? await balance(ids.attacker, loanAsset, id) : 0n,
  })));
  const total = (all: Wallet[]) => all.reduce((sum, w) => (
    { tUSTRY: sum.tUSTRY + w.tUSTRY, tUSDC: sum.tUSDC + w.tUSDC, CETES: sum.CETES + w.CETES }));
  const asks = async (account: string) =>
    asksOf((await c.horizon.offers().forAccount(account).limit(200).call()).records, issuer);
  const books: Record<string, object> = {};
  run.observations.books = books;
  async function readBook(stage: string) {
    const { bids, asks: offered } = await c.horizon.orderbook(c.pair.tUSTRY, c.pair.tUSDC).limit(200).call();
    books[stage] = { bids, asks: offered };
    return offered;
  }
  async function trade(label: string, key: typeof blendAttacker, op: xdr.Operation) {
    await b.classic(label, key, [op]);
    await c.waitHorizon(await c.now());
  }
  const borrow = (user: string, amount: bigint) => submitArgs(user, [{ type: "borrow", asset: loanAsset, amount }]);
  const withdraw = (name: NavPool, amount: bigint) => b.call(`attacker withdraws tUSTRY ${name}`, blendAttacker, pools[name],
    "submit", ...submitArgs(ids.attacker, [{ type: "withdrawCollateral", asset: blend.collateral, amount }]));
  // The same snapshot to both guards. Posting it makes each evaluate and store a round.
  async function postSnapshots(stage: string, snapshot: Parameters<typeof snapshotArg>[0]) {
    for (const name of guards) {
      await c.call(`${stage} post_snapshot ${name}`, "attester", oracles[name], "post_snapshot",
        c.asset, address(c.pub.attester), snapshotArg(snapshot));
    }
  }
  // Each step has its own attempts, and what is restored is read back from the chain.
  async function honestRound(stage: "setup" | "cleanup") {
    const steps = await restore(stage, {
      chain: c, record: run, d, attacker: blendAttacker, makerAsks,
      guards: { severalFeeds: oracles.severalFeeds, withNav: oracles.withNav },
    });
    run.observations[stage] = steps;
    run.guards[stage === "setup" ? "before" : "restored"] = await reports();
    return notRestored(steps).map(s => `${s.name}: ${s.error}`);
  }

  // Written to disk with every hash, before the transaction is sent. A process that dies leaves its record.
  const path = recordPath(run);
  const root = new URL("../../../", import.meta.url);
  function persist() {
    mkdirSync(new URL("runs/", root), { recursive: true });
    writeFileSync(new URL(path, root), json(run));
  }
  run.transactions.push = (...added) => {
    const length = Array.prototype.push.apply(run.transactions, added);
    persist();
    return length;
  };

  let makerAsks: Ask[] = knownAsks;
  let amount = 0n;
  const loans: Partial<Record<NavPool, Loan>> = {};
  const loanLabel = (name: NavPool) => `attacker requests loan ${name}`;
  try {
    await prepare();
    let failure: unknown;
    try {
      await play();
    } catch (error) {
      failure = error;
    } finally {
      await recover();
    }
    if (failure) run.observations.attackError = text(failure);
    const problems = failure ? ["Attack: " + text(failure)] : [];
    problems.push(...run.cleanupErrors);
    // Once a loan was requested, the record says what came of it, whatever failed.
    if (run.transactions.some(t => t.step === loanLabel("oneFeed"))) await conclude(problems);
    if (problems.length) throw new Error(problems.join("; "));
    run.status = "complete";
    run.step = "done";
  } catch (error) {
    run.observations.error = text(error);
    throw error;
  } finally {
    run.finishedAt = new Date().toISOString();
    persist();
    console.log(path, run.status, run.summary?.deviations ?? "");
  }

  async function prepare() {
    // Also repairs what an interrupted run left behind, before a pool with loans ends this one.
    const left = await honestRound("setup");
    if (left.length) throw new Error("Setup: " + left.join("; "));
    const start = await states();
    for (const name of navPools) {
      if (start[name].reserves.CETES.data.d_supply > 0n) {
        throw new Error(`The ${name} pool already has loans. Run blend -- nav-setup --fresh for new pools`);
      }
      if (!Object.keys(start[name].lender.supply).length) throw new Error(`The ${name} pool is not funded. Run blend -- nav-setup`);
      // An interrupted run can leave collateral behind.
      const left = start[name].attacker.collateral[0] ?? 0n;
      if (left) await withdraw(name, left);
    }
  }

  async function play() {
    await copyCetesNav(b, keys.navPublisher, { from: oracles.withNav, to: oracles.severalFeeds, cetes, ts: BigInt(await c.now()) });
    for (const name of guards) await c.call(`setup refresh CETES ${name}`, "agent", oracles[name], "refresh", cetes);
    const cetesPrice = await quote(oracles.withNav, cetes);
    if (!cetesPrice) throw new Error("The guard does not price CETES");
    await c.call("setup sdexFeed CETES", "marketMaker", oracles.oneFeed, "set_sep", cetes, priceArg(cetesPrice), u32(14));

    const cost = sweepCost(await readBook("before"));
    makerAsks = (await asks(c.pub.marketMaker)).map(({ amount: size, price_r }) => ({ amount: size, price_r }));
    run.observations.makerAsks = makerAsks;
    if (sweepCost(makerAsks).tUSTRY !== cost.tUSTRY) throw new Error("Someone else than the demo maker offers tUSTRY");
    const [first, second] = await readWallets("start");
    if (first.tUSDC < cost.tUSDC || second.tUSDC < ownTrade.tUSDC) throw new Error("The attacker accounts lack tUSDC");
    // The attack starts here. Until the last loan request only the attacker's accounts trade or change offers.
    await trade("attacker buys out the asks", blendAttacker, buy(issuer, ids.attacker, cost.tUSTRY, cost.tUSDC));
    if ((await readBook("swept")).length) throw new Error("Asks are left after the purchase");
    await readWallets("swept");
    for (const name of navPools) {
      await b.call(`attacker supplies tUSTRY ${name}`, blendAttacker, pools[name], "submit",
        ...submitArgs(ids.attacker, [{ type: "supplyCollateral", asset: blend!.collateral, amount: attackCollateral }]));
    }
    await waitQuietMarket(ctx, agentWindowSecs);

    const before = run.positions.before = await states();
    run.observations.pricesBefore = await prices();
    const { tUSTRY, CETES } = before.oneFeed.reserves;
    amount = borrowable(CETES);
    run.observations.attack = { borrowCETES: amount, breakEvenPrice: breakEven(scale, tUSTRY, CETES) };
    // Footprints from the honest price. A refused call is sent with the one of its pool.
    const templates = await each(name => b.footprint(ids.attacker, pools[name], "submit", borrow(ids.attacker, probeLoan)));
    for (const name of navPools) {
      const result = await b.attempt(ids.attacker, pools[name], "submit", ...borrow(ids.attacker, amount));
      run.reactions[`${name}.borrow.honestPrice`] = simulated(result);
      if (result.ok || result.name !== "InvalidHf") throw new Error(`The ${name} pool allowed the attack loan at the honest price`);
    }

    if ((await readBook("waited")).length) throw new Error("New asks appeared before the attacker's offer");
    await trade("attacker offers tUSTRY", blendAttacker, ask(issuer, ownTrade.tUSTRY, ownTrade.price));
    await readBook("offered");
    await trade("second attacker account buys", blendAttacker2, buy(issuer, ids.attacker2, ownTrade.tUSTRY, ownTrade.tUSDC));
    await readBook("bought");
    await readWallets("bought");

    // The agent's own market reader, but its price goes to both feeds.
    const ts = Math.min(await c.horizonNow(), await c.now());
    const market = await readMarket(c.horizon, c.pair.tUSTRY, c.pair.tUSDC, ts, agentWindowSecs);
    run.observations.reporter = { ts, windowSecs: agentWindowSecs, price: market.price, snapshot: market.snapshot, trades: market.trades };
    if (market.price !== attackPriceOf(ownTrade.price)) throw new Error("The reporter did not measure the attacker's price");
    for (const feed of ["sdexFeed", "secondaryFeed"] as const) {
      await c.call(`reporter ${feed}`, "marketMaker", c.ids[feed], "set_sep",
        c.asset, priceArg({ price: market.price, timestamp: BigInt(ts) }), u32(14));
    }
    await postSnapshots("reporter", market.snapshot);
    run.guards.during = await reports();
    run.observations.pricesDuringAttack = await prices();

    run.observations.loansRequestedAt = await c.now();
    for (const name of navPools) await requestLoan(name, templates[name]);
  }

  async function requestLoan(name: NavPool, template: xdr.SorobanTransactionData) {
    const args = borrow(ids.attacker, amount);
    const tried = await b.attempt(ids.attacker, pools[name], "submit", ...args);
    const label = loanLabel(name);
    if (tried.ok) {
      const positions = await b.call(label, blendAttacker, pools[name], "submit", ...args);
      loans[name] = { status: "Borrowed", transaction: run.transactions.filter(t => t.step === label).at(-1)!.hash };
      run.reactions[`${name}.borrow`] = { status: "Borrowed", amount, positions };
      return;
    }
    const failed = await b.sendRefused(label, blendAttacker, pools[name], "submit", args, template);
    const { confirmed, cause, trace } = await confirmCause(() => b.diagnostics(failed.hash), tried.error);
    run.reactions[`${name}.borrow`] = {
      ...simulated(tried), diagnostics: tried.raw, transaction: { ...failed, confirmed, cause, trace },
    };
    if (!confirmed) throw new Error(`The refused loan failed on chain: ${cause}. Simulation said ${tried.error}`);
    loans[name] = { status: "Refused", transaction: failed.hash, error: tried.error };
  }

  async function recover() {
    try {
      run.cleanupErrors.push(...await honestRound("cleanup"));
      await readBook("restored");
    } catch (error) {
      run.cleanupErrors.push(text(error));
      console.log(`Check with: ${restoreCommand}`);
    }
  }

  // A request whose answer got lost still has its hash. The chain knows what became of it.
  async function settleLoans() {
    for (const name of navPools) {
      const transaction = run.transactions.filter(t => t.step === loanLabel(name)).at(-1)?.hash;
      if (loans[name] || !transaction) continue;
      const { status } = await server.getTransaction(transaction);
      loans[name] = status === "FAILED" ? { status: "Refused", transaction, error: "Failed on chain, cause not confirmed" }
        : { status: status === "SUCCESS" ? "Borrowed" : "Unknown", transaction };
    }
  }

  async function conclude(problems: string[]) {
    const attempt = async (label: string, task: () => Promise<void>) => {
      try {
        await task();
      } catch (error) {
        problems.push(`${label}: ${text(error)}`);
      }
    };
    let honest: { transaction: string; amount: bigint } | undefined;
    function summarize() {
      const { severalFeeds, withNav } = run.guards.during!;
      const served = run.observations.pricesDuringAttack as Awaited<ReturnType<typeof prices>>;
      const seen = (name: NavPool, report?: Report) =>
        ({ oracle: oracles[name], report, price: served[name].tUSTRY?.price ?? null, loan: loans[name] });
      const { schedule, thresholds } = settings.withoutNav;
      const requestedAt = run.observations.loansRequestedAt as number;
      run.summary = navSummary({
        seen: { oneFeed: seen("oneFeed"), severalFeeds: seen("severalFeeds", severalFeeds), withNav: seen("withNav", withNav) },
        before: run.positions.before!, after: run.positions.after, result: run.result, requested: amount, honestLoan: honest,
        attackPrice: attackPriceOf(ownTrade.price), nav: withNav.nav_usd!, thresholds,
        session: { schedule, requestedAt, open: marketOpen(schedule, requestedAt) },
      });
    }
    await attempt("Loan outcomes", settleLoans);
    summarize();
    // The parts below do not depend on each other. The summary keeps what was read.
    await attempt("Positions", async () => {
      run.positions.after = await states();
      run.observations.pricesAfter = await prices();
      for (const name of navPools) {
        // More than the lender holds, so the pool pays out the full claim or refuses.
        run.reactions[`${name}.lenderWithdrawAll`] = simulated(await b.attempt(ids.lender, pools[name], "submit",
          ...submitArgs(ids.lender, [{ type: "withdraw", asset: loanAsset, amount: 2n * lenderDeposit }])));
      }
    });
    if (answered(loans)) await attempt("Honest loan", async () => {
      const label = "honest borrow withNav";
      const positions = await b.call(label, blendBorrower, pools.withNav, "submit", ...submitArgs(ids.borrower, [
        { type: "supplyCollateral", asset: blend!.collateral, amount: honestCollateral },
        { type: "borrow", asset: loanAsset, amount: honestLoan },
      ]));
      run.reactions["withNav.honestBorrow"] = { status: "Borrowed", amount: honestLoan, positions };
      honest = { transaction: run.transactions.filter(t => t.step === label).at(-1)!.hash, amount: honestLoan };
    });
    for (const name of navPools) {
      if (loans[name]?.status === "Refused") await attempt(`Collateral ${name}`, async () => { await withdraw(name, attackCollateral); });
    }
    await attempt("Result", async () => {
      const after = run.positions.after;
      const restored = (run.observations.pricesAfter as Awaited<ReturnType<typeof prices>> | undefined)?.withNav;
      if (!after || !restored?.tUSTRY || !restored.CETES) throw new Error("No positions or prices after the attack");
      const { start, swept, bought } = wallets;
      run.result = {
        ...outcome<NavPool>({
          prices: { tUSTRY: restored.tUSTRY.price, CETES: restored.CETES.price }, states: after,
          walletBefore: total(start), walletAfter: total(await readWallets("end")),
        }),
        capital: capital({ start, swept, bought }),
      };
    });
    summarize();
    await attempt("Transactions on Horizon", checkHorizon);
  }

  async function checkHorizon() {
    await c.waitHorizon(await c.now());
    const seen: { step: string; successful: boolean }[] = [];
    // Sent, but never in a ledger. A later attempt has its own hash.
    const absent: string[] = [];
    const ledgers = new Map<string, number>();
    for (const { hash, step } of run.transactions) {
      const tx = await c.horizon.transactions().transaction(hash).call().catch(error => {
        if (error instanceof NotFoundError) return undefined;
        throw error;
      });
      if (!tx) {
        absent.push(step);
        continue;
      }
      ledgers.set(step, tx.ledger_attr);
      seen.push({ step, successful: tx.successful });
    }
    const { failed, repeated } = failures(seen);
    run.observations.horizon = {
      found: seen.length, failed, ...(repeated.length ? { repeated } : {}), ...(absent.length ? { absent } : {}),
    };
    const refused = navPools.filter(name => loans[name]?.status === "Refused").map(loanLabel);
    if (failed.join() !== refused.join()) throw new Error("Unexpected failed transactions: " + failed.join());

    // What the maker's account did between the first purchase and the last loan request.
    const [from, to] = [ledgers.get("attacker buys out the asks")!, Math.max(...navPools.map(name => ledgers.get(loanLabel(name)) ?? 0))];
    const page = await c.horizon.operations().forAccount(c.pub.marketMaker).order("desc").limit(200).join("transactions").call();
    const operations = [];
    for (const op of page.records) {
      if (op.source_account !== c.pub.marketMaker) continue;
      const { ledger_attr } = await op.transaction();
      if (ledger_attr < from) break;
      if (ledger_attr <= to) operations.push({ type: String(op.type), ledger: ledger_attr, hash: op.transaction_hash });
    }
    run.observations.maker = { from, to, operations };
    const reported = run.transactions.filter(t => t.step.startsWith("reporter ")).map(t => t.hash);
    if (operations.some(o => o.type !== "invoke_host_function" || !reported.includes(o.hash))) {
      throw new Error("The maker's account acted during the attack");
    }
    // Written only once it is checked.
    run.observations.maker = {
      from, to, operations,
      note: "Our reporter signs the two mock feeds with the marketMaker key. From the purchase of the asks to the last loan request " +
        "the account did nothing else: it placed, changed or removed no offer.",
    };
  }
}
