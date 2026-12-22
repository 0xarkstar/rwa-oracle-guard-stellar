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
import { borrowable, breakEven, positionData } from "./math.js";
import {
  attackCollateral, honestCollateral, honestLoan, lenderDeposit, poolSettings, probeLoan, pumpPrice, reserveSettings,
} from "./plan.js";
import { confirmCause } from "./refusal.js";
import { outcome, type Wallet } from "./result.js";

type Price = { price: bigint; timestamp: bigint } | null;
type PoolState = Awaited<ReturnType<typeof poolState>>;
export type BlendRun = Run & {
  scenario: "blend-pool"; pools: Record<Side, string>; accounts: Record<string, string>; settings: object;
  positions: { before?: Record<Side, PoolState>; after?: Record<Side, PoolState> };
  result?: ReturnType<typeof outcome>;
};

async function poolState(source: string, pool: string, ids: { collateral: string; borrowable: string },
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
  const { blendAttacker, blendBorrower } = keys;
  const ids = { attacker: blendAttacker.publicKey(), lender: keys.blendLender.publicKey(), borrower: blendBorrower.publicKey() };
  const record: BlendRun = {
    scenario: "blend-pool", network: "testnet", startedAt: new Date().toISOString(), asset: blend.collateral,
    contracts: { ...d.contracts, blendPoolFactory: blend.poolFactory, blendBackstop: blend.backstop },
    pools, accounts: ids,
    settings: {
      pool: poolSettings, reserves: { tUSTRY: reserveSettings.collateral, CETES: reserveSettings.borrowable },
      lenderDeposit, attackCollateral, pump: { price: pumpPrice, amount: "0.1 tUSTRY" },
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
    const wallet = async (): Promise<Wallet> => ({
      tUSTRY: await balance(ids.attacker, collateral, ids.attacker),
      tUSDC: await balance(ids.attacker, d.assets.tUSDC.sacId, ids.attacker),
      CETES: await balance(ids.attacker, loanAsset, ids.attacker),
    });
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
    const walletBefore = await wallet();

    let halted;
    let failure: unknown;
    try {
      await ensureDemoTrades(ctx);
      await waitQuietMarket(ctx, agentWindowSecs);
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

      for (const side of sides) {
        await b.call(`attacker supplies tUSTRY ${side}`, blendAttacker, pool[side], "submit",
          ...submitArgs(ids.attacker, [{ type: "supplyCollateral", asset: collateral, amount: attackCollateral }]));
      }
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

      await c.pump("thin-pump", blendAttacker, pumpPrice);
      runAgentPass(ctx, "blend-pool agent pass");
      expectWatcher(ctx, "commit", "ThinMarket");
      const after = await readStatus(ctx);
      run.guard.after = after;
      if (after.state !== "Halt") throw new Error(`Guard was ${after.state} after the thin pump`);
      const seen = await oracles();
      run.observations.oraclesDuringAttack = seen;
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
    run.result = outcome({
      prices: { tUSTRY: prices.tUSTRY.price, CETES: prices.CETES.price }, states: run.positions.after,
      walletBefore, walletAfter: await wallet(),
    });
    await checkHorizon(ctx);

    async function withdraw(side: Side, amount: bigint) {
      await b.call(`attacker withdraws tUSTRY ${side}`, blendAttacker, pool[side], "submit",
        ...submitArgs(ids.attacker, [{ type: "withdrawCollateral", asset: collateral, amount }]));
    }
  }
}

function simulated(result: { ok: true; value: unknown } | { ok: false; error: string; name: string }) {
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
  if (failed.join() !== "attacker borrow refused guard") throw new Error("Unexpected failed transactions: " + failed.join());
}
