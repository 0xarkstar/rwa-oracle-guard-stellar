import { mkdirSync, writeFileSync } from "node:fs";
import { scValToNative as native, xdr } from "@stellar/stellar-sdk";
import { assetScVal } from "../deploy/guardConfig.js";
import { loadDeployment, scale } from "../deploy/plan.js";
import { guardReport, agentWindowSecs, type GuardReportValue } from "../attack/plan.js";
import { json, recordPath, summarizeChallenges, type Run } from "../attack/record.js";
import {
  ensureDemoTrades, expectWatcher, postHonestSnapshot, PRICE_ONE, publishNav, readJournal, readStatus,
  refreshAndRecord, restoreTustry, runAgentPass, setPriceFeeds, waitQuietMarket, type Ctx,
} from "../attack/replay.js";
import { connect, priceArg, u32 } from "../attack/testnet.js";
import { loadBlendKeys } from "../testnet.js";
import {
  balance, client, readPositions, readReserve, sides, submitArgs, type Side, type WithBlend,
} from "./chain.js";
import { ask, asksOf, buy, capital, replenish, sweepCost, type Ask } from "./market.js";
import { borrowable, breakEven } from "./math.js";
import {
  attackCollateral, honestCollateral, honestLoan, lenderDeposit, ownTrade, poolSettings, probeLoan, reserveSettings,
} from "./plan.js";
import { confirmCause } from "./refusal.js";
import { outcome, type Wallet } from "./result.js";

type Price = { price: bigint; timestamp: bigint } | null;
type PoolState = Awaited<ReturnType<typeof poolState>>;
export type BlendRun = Run & {
  scenario: "blend-pool"; pools: Record<Side, string>; accounts: Record<string, string>; settings: object;
  positions: { before?: Record<Side, PoolState>; after?: Record<Side, PoolState> };
  result?: ReturnType<typeof outcome<Side>> & { capital: ReturnType<typeof capital> };
};

export async function poolState(source: string, pool: string, ids: { collateral: string; borrowable: string },
  accounts: { attacker: string; lender: string }) {
  const [collateral, loan, attacker, lender, collateralHeld, loanHeld] = await Promise.all([
    readReserve(source, pool, ids.collateral), readReserve(source, pool, ids.borrowable),
    readPositions(source, pool, accounts.attacker), readPositions(source, pool, accounts.lender),
    balance(source, ids.collateral, pool), balance(source, ids.borrowable, pool),
  ]);
  return { attacker, lender, reserves: { tUSTRY: collateral, CETES: loan }, held: { tUSTRY: collateralHeld, CETES: loanHeld } };
}

export async function attack() {
  const d: WithBlend = loadDeployment();
  const blend = d.blend;
  if (!d.contracts || !blend?.pools || blend.pending) throw new Error("Run blend -- setup first");
  const pools = blend.pools;
  const keys = loadBlendKeys();
  const { blendAttacker, blendAttacker2, blendBorrower } = keys;
  const ids = { attacker: blendAttacker.publicKey(), attacker2: blendAttacker2.publicKey(), lender: keys.blendLender.publicKey(), borrower: blendBorrower.publicKey() };
  const record: BlendRun = {
    scenario: "blend-pool", network: "testnet", startedAt: new Date().toISOString(), asset: blend.collateral,
    contracts: { ...d.contracts, blendPoolFactory: blend.poolFactory, blendBackstop: blend.backstop },
    pools, accounts: ids,
    settings: {
      pool: poolSettings, reserves: { tUSTRY: reserveSettings.collateral, CETES: reserveSettings.borrowable },
      lenderDeposit, attackCollateral, ownTrade,
    },
    transactions: [], watcher: [], guard: {}, reactions: {}, positions: {}, observations: {},
    status: "incomplete", step: "start", cleanupErrors: [],
  };
  try {
    const chain = connect(record, d);
    const ctx: Ctx = { c: chain, record, watch: { start: readJournal().length }, d };
    await play(ctx, record, blend.pools);
    record.status = "complete";
    record.step = "done";
  } catch (error) {
    record.observations.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    record.finishedAt = new Date().toISOString();
    record.challenges = summarizeChallenges(record.watcher);
    const root = new URL("../../../", import.meta.url);
    const path = recordPath(record);
    mkdirSync(new URL("runs/", root), { recursive: true });
    writeFileSync(new URL(path, root), json(record));
    console.log(path, record.status);
  }

  async function play(ctx: Ctx, run: BlendRun, pool: Record<Side, string>) {
    const { c } = ctx;
    const b = client(run.transactions, c.step);
    const { collateral, borrowable: loanAsset } = blend!;
    const cetes = assetScVal({ tag: "Stellar", values: [loanAsset] });
    const feeds = { guard: c.ids.guard, naive: c.ids.sdexFeed };
    const quote = async (side: Side, asset: xdr.ScVal) => (await c.query(feeds[side], "lastprice", asset) ?? null) as Price;
    const oracles = async () => ({
      guard: { tUSTRY: await quote("guard", c.asset), CETES: await quote("guard", cetes) },
      naive: { tUSTRY: await quote("naive", c.asset), CETES: await quote("naive", cetes) },
    });
    const states = async () => ({
      guard: await poolState(ids.attacker, pool.guard, blend!, ids),
      naive: await poolState(ids.attacker, pool.naive, blend!, ids),
    });
    // The first attacker account, then the second.
    const wallets: Record<string, Wallet[]> = {};
    run.observations.wallets = wallets;
    const readWallets = async (stage: string) => wallets[stage] = await Promise.all([ids.attacker, ids.attacker2].map(async id => ({
      tUSTRY: await balance(ids.attacker, collateral, id),
      tUSDC: await balance(ids.attacker, d.assets.tUSDC.sacId, id),
      // The second account has no CETES trustline.
      CETES: id === ids.attacker ? await balance(ids.attacker, loanAsset, id) : 0n,
    })));
    const total = (all: Wallet[]) => all.reduce((sum, w) => (
      { tUSTRY: sum.tUSTRY + w.tUSTRY, tUSDC: sum.tUSDC + w.tUSDC, CETES: sum.CETES + w.CETES }));
    const issuer = c.pub.issuer;
    const asks = async (account: string) =>
      asksOf((await c.horizon.offers().forAccount(account).limit(200).call()).records, issuer);
    const books: Record<string, object> = {};
    run.observations.books = books;
    const readBook = async (stage: string) => {
      const { bids, asks: offered } = await c.horizon.orderbook(c.pair.tUSTRY, c.pair.tUSDC).limit(200).call();
      books[stage] = { bids, asks: offered };
      return offered;
    };
    async function trade(label: string, key: typeof blendAttacker, op: xdr.Operation) {
      await b.classic(label, key, [op]);
      await c.waitHorizon(await c.now());
    }
    const borrow = (user: string, amount: bigint) => submitArgs(user, [{ type: "borrow", asset: loanAsset, amount }]);

    const start = await states();
    for (const side of sides) {
      if (start[side].reserves.CETES.data.d_supply > 0n) {
        throw new Error(`The ${side} pool already has loans. Run blend -- setup --fresh for a new pair`);
      }
      // An interrupted run can leave collateral behind.
      const left = start[side].attacker.collateral[0] ?? 0n;
      if (left) await withdraw(side, left);
    }
    for (const offer of await asks(ids.attacker)) {
      await trade("attacker cancels an old offer", blendAttacker, ask(issuer, 0n, offer.price_r, String(offer.id)));
    }

    let makerAsks: Ask[] = [];
    let halted;
    let failure: unknown;
    try {
      await ensureDemoTrades(ctx);
      await setPriceFeeds(ctx, PRICE_ONE, "setup");
      await postHonestSnapshot(ctx, "setup post_snapshot");
      await publishNav(ctx, "navPublisher", PRICE_ONE, "setup NAV navPublisher");
      await publishNav(ctx, "navPublisher2", PRICE_ONE, "setup NAV navPublisher2");
      const before = await refreshAndRecord(ctx, "setup refresh", "before");
      if (before.state !== "Normal" || before.reasonNames.length) {
        throw new Error(`Baseline guard state is ${before.state} ${before.reasonNames.join(",")}`);
      }
      run.guard.cetes = guardReport(
        await c.call("setup refresh CETES", "agent", c.ids.guard, "refresh", cetes) as GuardReportValue);
      const cetesPrice = await quote("guard", cetes);
      if (!cetesPrice) throw new Error("The guard does not price CETES. Publish its NAV first");
      await c.call("setup sdexFeed CETES", "marketMaker", c.ids.sdexFeed, "set_sep", cetes, priceArg(cetesPrice), u32(14));

      const resting = await readBook("before");
      makerAsks = (await asks(c.pub.marketMaker)).map(({ amount, price_r }) => ({ amount, price_r }));
      const cost = sweepCost(resting);
      if (sweepCost(makerAsks).tUSTRY !== cost.tUSTRY) throw new Error("Someone else than the demo maker offers tUSTRY");
      await readWallets("start");
      // The attack starts here. Until the refused loan only the attacker's accounts trade or change offers.
      await trade("attacker buys out the asks", blendAttacker, buy(issuer, ids.attacker, cost.tUSTRY, cost.tUSDC));
      if ((await readBook("swept")).length) throw new Error("Asks are left after the purchase");
      await readWallets("swept");

      for (const side of sides) {
        await b.call(`attacker supplies tUSTRY ${side}`, blendAttacker, pool[side], "submit",
          ...submitArgs(ids.attacker, [{ type: "supplyCollateral", asset: collateral, amount: attackCollateral }]));
      }
      // The reporter averages the trades of its window. The purchase at the posted prices must have left it.
      await waitQuietMarket(ctx, agentWindowSecs);
      run.positions.before = await states();
      run.observations.oraclesBefore = await oracles();
      const { tUSTRY, CETES } = run.positions.before.naive.reserves;
      const amount = borrowable(CETES);
      run.observations.attack = {
        borrowCETES: amount, breakEvenPrice: breakEven(scale, tUSTRY, CETES),
        note: "At or below breakEvenPrice a maximum loan is still covered by tUSTRY at USD 1.00.",
      };
      // The guard answers Blend directly while it is Normal. This footprint is reused for the refused call.
      const template = await b.footprint(ids.attacker, pool.guard, "submit", borrow(ids.attacker, probeLoan));
      for (const side of sides) {
        const result = await b.attempt(ids.attacker, pool[side], "submit", ...borrow(ids.attacker, amount));
        run.reactions[`${side}.borrow.honestPrice`] = simulated(result);
        if (result.ok || result.name !== "InvalidHf") throw new Error(`${side} pool allowed the attack loan at the honest price`);
      }

      if ((await readBook("waited")).length) throw new Error("New asks appeared before the attacker's offer");
      await trade("attacker offers tUSTRY", blendAttacker, ask(issuer, ownTrade.tUSTRY, ownTrade.price));
      await readBook("offered");
      await trade("second attacker account buys", blendAttacker2, buy(issuer, ids.attacker2, ownTrade.tUSTRY, ownTrade.tUSDC));
      await readBook("bought");
      await readWallets("bought");
      runAgentPass(ctx, "blend-pool agent pass");
      expectWatcher(ctx, "commit", "ThinMarket");
      const after = await readStatus(ctx);
      run.guard.after = after;
      if (after.state !== "Halt") throw new Error(`Guard was ${after.state} after the thin pump`);
      const seen = await oracles();
      run.observations.oraclesDuringAttack = seen;
      if (seen.naive.tUSTRY?.price !== scale * BigInt(ownTrade.price.n) / BigInt(ownTrade.price.d)) {
        throw new Error("The reporter did not write the attacker's price");
      }
      if (seen.guard.tUSTRY !== null) throw new Error("The halted guard still returned a price");

      run.reactions["naive.borrow"] = {
        status: "Borrowed", amount,
        positions: await b.call("attacker borrows CETES naive", blendAttacker, pool.naive, "submit", ...borrow(ids.attacker, amount)),
      };
      const refused = await b.attempt(ids.attacker, pool.guard, "submit", ...borrow(ids.attacker, amount));
      if (refused.ok) throw new Error("The guarded pool accepted the attack loan");
      const failed = await b.sendRefused("attacker borrow refused guard", blendAttacker, pool.guard, "submit",
        borrow(ids.attacker, amount), template);
      // A stale footprint would also fail, for a reason that proves nothing.
      const { confirmed, cause, trace } = await confirmCause(() => b.diagnostics(failed.hash), refused.error);
      run.reactions["guard.borrow"] = {
        ...simulated(refused), diagnostics: refused.raw, transaction: { ...failed, confirmed, cause, trace },
      };
      if (!confirmed) throw new Error(`The refused loan failed on chain: ${cause}. Simulation said ${refused.error}`);
      halted = true;
    } catch (error) {
      failure = error;
    } finally {
      try {
        for (const offer of await asks(ids.attacker)) {
          await trade("cleanup attacker cancels the offer", blendAttacker, ask(issuer, 0n, offer.price_r, String(offer.id)));
        }
        const missing = replenish(issuer, makerAsks, await asks(c.pub.marketMaker));
        if (missing.length) {
          await b.classic("cleanup maker posts its asks again", c.keys!.marketMaker, missing);
          await c.waitHorizon(await c.now());
        }
        await readBook("restored");
      } catch (error) {
        run.cleanupErrors.push("order book: " + (error instanceof Error ? error.message : String(error)));
      }
      await restoreTustry(ctx, { freeze: false });
    }
    if (failure) throw failure;
    if (!halted || run.cleanupErrors.length) throw new Error("Cleanup failed: " + run.cleanupErrors[0]);

    run.positions.after = await states();
    run.observations.oraclesAfter = await oracles();
    for (const side of sides) {
      // More than the lender holds, so Blend pays out the full claim or refuses.
      run.reactions[`${side}.lenderWithdrawAll`] = simulated(await b.attempt(ids.lender, pool[side], "submit",
        ...submitArgs(ids.lender, [{ type: "withdraw", asset: loanAsset, amount: 2n * lenderDeposit }])));
    }
    run.reactions["guard.honestBorrow"] = {
      status: "Borrowed", amount: honestLoan,
      positions: await b.call("honest borrow guard", blendBorrower, pool.guard, "submit", ...submitArgs(ids.borrower, [
        { type: "supplyCollateral", asset: collateral, amount: honestCollateral },
        { type: "borrow", asset: loanAsset, amount: honestLoan },
      ])),
    };
    await withdraw("guard", attackCollateral);

    const prices = (run.observations.oraclesAfter as Awaited<ReturnType<typeof oracles>>).guard;
    if (!prices.tUSTRY || !prices.CETES) throw new Error("The restored guard returned no price");
    const { start: first, swept, bought } = wallets;
    run.result = {
      ...outcome<Side>({
        prices: { tUSTRY: prices.tUSTRY.price, CETES: prices.CETES.price }, states: run.positions.after,
        walletBefore: total(first), walletAfter: total(await readWallets("end")),
      }),
      capital: capital({ start: first, swept, bought }),
    };
    await checkHorizon(ctx);

    async function withdraw(side: Side, amount: bigint) {
      await b.call(`attacker withdraws tUSTRY ${side}`, blendAttacker, pool[side], "submit",
        ...submitArgs(ids.attacker, [{ type: "withdrawCollateral", asset: collateral, amount }]));
    }
  }
}

export function simulated(result: { ok: true; value: unknown } | { ok: false; error: string; name: string }) {
  return result.ok ? { simulation: true, status: "Accepted" }
    : { simulation: true, status: "Refused", error: result.error, name: result.name };
}

async function checkHorizon({ c, record }: Ctx) {
  await c.waitHorizon(await c.now());
  const failed: string[] = [];
  for (const { hash, step } of record.transactions) {
    const tx = await c.horizon.transactions().transaction(hash).call();
    if (!tx.successful) failed.push(step);
  }
  record.observations.horizon = { found: record.transactions.length, failed };
  await checkMaker();
  if (failed.join() !== "attacker borrow refused guard") throw new Error("Unexpected failed transactions: " + failed.join());

  // What the maker's account did on chain between the first purchase and the refused loan.
  async function checkMaker() {
    const ledger = async (step: string) => (await c.horizon.transactions()
      .transaction(record.transactions.find(t => t.step === step)!.hash).call()).ledger_attr;
    const [from, to] = [await ledger("attacker buys out the asks"), await ledger("attacker borrow refused guard")];
    const page = await c.horizon.operations().forAccount(c.pub.marketMaker).order("desc").limit(200).join("transactions").call();
    const operations = [];
    for (const op of page.records) {
      if (op.source_account !== c.pub.marketMaker) continue;
      const { ledger_attr } = await op.transaction();
      if (ledger_attr < from) break;
      if (ledger_attr <= to) operations.push({ type: String(op.type), ledger: ledger_attr, hash: op.transaction_hash });
    }
    record.observations.maker = {
      from, to, operations,
      note: "The reporter signs the two mock feeds with the marketMaker key. The account placed, changed or removed no offer.",
    };
    const reported = record.watcher.filter(e => ["set_sdex", "set_mock_secondary"].includes(e.action)).map(e => e.tx);
    if (operations.some(o => o.type !== "invoke_host_function" || !reported.includes(o.hash))) {
      throw new Error("The maker's account acted during the attack");
    }
  }
}
