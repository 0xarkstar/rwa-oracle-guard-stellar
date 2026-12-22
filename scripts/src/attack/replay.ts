import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { xdr, scValToNative as native } from "@stellar/stellar-sdk";
import { assetConfigs, assetScVal } from "../deploy/guardConfig.js";
import { loadDeployment, marketSeed, scale, token, type Deployment } from "../deploy/plan.js";
import { read } from "../deploy/rpc.js";
import { getMarketSnapshot } from "../market.js";
import { demoAssets, type KeyRole } from "../testnet.js";
import {
  agentWindowSecs, assertGuardedExerciseRefused, closedMoveBps, failureReaction, guardReport,
  marketOpen, reaction, simulateClosedMove, type GuardReportValue, type Scenario,
} from "./plan.js";
import { save, summarizeChallenges, type Run, type WatcherEvent } from "./record.js";
import {
  address, bool, configure, connect, freshMarkets, i128, priceArg, shortConfig, snapshotArg,
  u32, u64, until, variant, type Chain,
} from "./testnet.js";

const repoRoot = new URL("../../../", import.meta.url);
const repoPath = fileURLToPath(repoRoot);
const journalFile = new URL("agent/state/events.jsonl", repoRoot);

export const PRICE_ONE = scale;
const PERP_COLLATERAL = 10n * token;
const PERP_SIZE = 100n * token;
const CALL_UNITS = 10n;
const BET_YES = 5n * token;
const BET_NO = 1n * token;
const FAKE_DEEP = {
  volume_24h_usd: 1_000_000n * scale,
  trades_24h: 10_000,
  unique_traders_24h: 50,
  depth_usd: 100_000n * scale,
};

type Watch = { start: number };
export type Ctx = { c: Chain; record: Run; watch: Watch; d: Deployment };
type Fresh = ReturnType<typeof freshMarkets>;
export type RestoreState = { freeze: boolean; originalConfig?: xdr.ScVal };

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function readJournal(): WatcherEvent[] {
  if (!existsSync(journalFile)) return [];
  return readFileSync(journalFile, "utf8").split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as WatcherEvent);
}

function syncWatcher(ctx: Ctx) {
  const events = readJournal();
  const fresh = events.slice(ctx.watch.start);
  ctx.watch.start = events.length;
  for (const event of fresh) {
    ctx.record.watcher.push(event);
    if (typeof event.tx === "string" && /^[a-f0-9]{64}$/.test(event.tx) &&
        !ctx.record.transactions.some(t => t.hash === event.tx)) {
      ctx.record.transactions.push({ step: `agent ${event.action}`, hash: event.tx });
    }
  }
  return fresh;
}

function tail(text: string | null | undefined) {
  return (text ?? "").trim().split("\n").filter(Boolean).slice(-6).join(" | ").slice(0, 600);
}

export function runAgentPass(ctx: Ctx, label: string) {
  const result = spawnSync("npm", ["--prefix", "agent", "run", "once"], {
    cwd: repoPath, encoding: "utf8", maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, ANTHROPIC_API_KEY: "" },
  });
  const fresh = syncWatcher(ctx);
  const passes = (ctx.record.observations.agentPasses ??= []) as unknown[];
  const pass = { label, exit: result.status, error: result.status === 0 ? null : tail(result.stderr || result.stdout) };
  passes.push(pass);
  if (result.error) throw result.error;
  return { events: fresh, exit: result.status };
}

export function expectWatcher(ctx: Ctx, action: string, kind?: string) {
  const event = ctx.record.watcher.find(e => e.action === action && e.result === "ok" &&
    (!kind || e.kind === kind));
  if (!event) throw new Error(`Watcher agent did not record ${action}${kind ? " " + kind : ""}`);
  return event;
}

export async function readStatus(ctx: Ctx) {
  const raw = await ctx.c.query(ctx.c.ids.guard, "status", ctx.c.asset) as GuardReportValue;
  return guardReport(raw);
}

export async function refreshAndRecord(ctx: Ctx, label: string, stage?: string) {
  const raw = await ctx.c.call(label, "agent", ctx.c.ids.guard, "refresh", ctx.c.asset) as GuardReportValue;
  const report = guardReport(raw);
  if (stage) ctx.record.guard[stage] = report;
  return report;
}

async function tryCall<T = unknown>(ctx: Ctx, label: string, role: KeyRole, id: string,
  method: string, ...args: xdr.ScVal[]): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    const value = await ctx.c.call(label, role, id, method, ...args) as T;
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function horizonSnapshot(ctx: Ctx) {
  const c = ctx.c;
  await c.waitHorizon(await c.now());
  const horizonTs = await c.horizonNow();
  const { tUSTRY, tUSDC } = demoAssets(c.pub.issuer);
  const book = await getMarketSnapshot(c.horizon, tUSTRY, tUSDC, 86_400, horizonTs);
  const { snapshot } = marketSeed(book);
  const ledgerTs = await c.now();
  return { ...snapshot, ts: BigInt(Math.min(Number(snapshot.ts), ledgerTs)) };
}

export async function postSnapshot(ctx: Ctx, label: string, snapshot: Awaited<ReturnType<typeof horizonSnapshot>>) {
  const c = ctx.c;
  await c.call(label, "attester", c.ids.guard, "post_snapshot",
    c.asset, address(c.pub.attester), snapshotArg(snapshot));
}

export async function postHonestSnapshot(ctx: Ctx, label: string) {
  const snapshot = await horizonSnapshot(ctx);
  await postSnapshot(ctx, label, snapshot);
  return snapshot;
}

export async function publishNav(ctx: Ctx, role: "navPublisher" | "navPublisher2", nav: bigint, label: string) {
  const c = ctx.c;
  let ts = await c.now();
  const last = c.lastNavTs.get(role) ?? 0n;
  while (BigInt(ts) <= last) {
    await wait(1000);
    ts = await c.now();
  }
  c.lastNavTs.set(role, BigInt(ts));
  await c.call(label, role, c.ids.guard, "publish_nav",
    c.asset, address(c.pub[role]), i128(nav), u64(ts));
}

export async function ensureDemoTrades(ctx: Ctx) {
  const c = ctx.c;
  for (let attempt = 0; attempt < 20; attempt++) {
    const snapshot = await horizonSnapshot(ctx);
    const volume = snapshot.volume_24h_usd;
    if (snapshot.trades_24h >= 2 && volume >= scale) return { seeded: attempt > 0, snapshot };
    if (attempt === 0) {
      await c.seed("setup renew demo trades");
    } else {
      await wait(2000);
    }
    const check = await horizonSnapshot(ctx);
    if (check.trades_24h >= 2 && check.volume_24h_usd >= scale) return { seeded: true, snapshot: check };
    if (attempt === 19) break;
    await wait(2000);
  }
  throw new Error("Demo tUSTRY trades are still below the guard minimums");
}

export async function waitQuietMarket(ctx: Ctx, seconds: number) {
  const { tUSTRY, tUSDC } = demoAssets(ctx.c.pub.issuer);
  const page = await ctx.c.horizon.trades().forAssetPair(tUSTRY, tUSDC).order("desc").limit(1).call();
  const latest = page.records[0];
  if (!latest) return;
  const target = Math.floor(Date.parse(latest.ledger_close_time) / 1000) + seconds + 5;
  if (await ctx.c.now() < target) {
    console.log("wait for quiet trade window", target);
    await until(target);
  }
}

export async function setPriceFeeds(ctx: Ctx, price: bigint, prefix: string) {
  const c = ctx.c;
  const sdexTs = await c.now();
  await c.call(`${prefix} sdexFeed set_sep`, "marketMaker", c.ids.sdexFeed, "set_sep",
    c.asset, priceArg({ price, timestamp: BigInt(sdexTs) }), u32(14));
  const secondaryTs = await c.now();
  await c.call(`${prefix} secondaryFeed set_sep`, "marketMaker", c.ids.secondaryFeed, "set_sep",
    c.asset, priceArg({ price, timestamp: BigInt(secondaryTs) }), u32(14));
}

async function openConsumers(ctx: Ctx, fresh: Fresh) {
  const c = ctx.c;
  const { pub, ids } = c;
  const nowTs = await c.now();
  if (nowTs >= Number(fresh.markets.closeTs)) {
    throw new Error("Prediction markets closed before the scenario could place bets");
  }
  if (nowTs >= Number(fresh.markets.expiryTs)) {
    throw new Error("Call series expired before the scenario could buy");
  }
  for (const side of ["guard", "naive"] as const) {
    await c.call(`perpLite.open ${side}`, "distributor", fresh.perp, "open",
      address(pub.distributor), u64(fresh.perps[side]), bool(false),
      i128(PERP_COLLATERAL), i128(PERP_SIZE));
    await c.call(`optionLite.buy ${side}`, "distributor", fresh.options, "buy",
      address(pub.distributor), u64(fresh.series[side]), i128(CALL_UNITS));
  }
  for (const side of ["guard", "naive"] as const) {
    await c.call(`predictionMarket.bet ${side} Yes`, "distributor", ids.predictionMarket, "bet",
      address(pub.distributor), u64(fresh.markets[side]), variant("Yes"), i128(BET_YES));
    await c.call(`predictionMarket.bet ${side} No`, "trader", ids.predictionMarket, "bet",
      address(pub.trader), u64(fresh.markets[side]), variant("No"), i128(BET_NO));
  }
}

async function marketStatus(ctx: Ctx, id: string) {
  const market = await ctx.c.query(ctx.c.ids.predictionMarket, "market", u64(id)) as { status: unknown[] };
  return market.status;
}

async function settlePrediction(ctx: Ctx, label: string, id: string) {
  const status = await marketStatus(ctx, id);
  if (status[0] === "Settled" || status[0] === "Void") return status;
  const value = await ctx.c.call(label, "agent", ctx.c.ids.predictionMarket, "settle", u64(id));
  return value as unknown[];
}

async function recordConsumerReactions(ctx: Ctx, fresh: Fresh, scenario: Scenario) {
  const c = ctx.c;
  const record = ctx.record;
  const { pub } = c;
  const guardPaused = { status: "OraclePaused" };

  for (const side of ["guard", "naive"] as const) {
    const result = await tryCall(ctx, `perpLite.liquidate ${side}`, "agent", fresh.perp,
      "liquidate", address(pub.agent), u64(fresh.perps[side]), address(pub.distributor));
    const decoded = result.ok ? reaction(result.value) : failureReaction("perp", result.error);
    record.reactions[`perp.${side}.liquidate`] = decoded;
    if (side === "guard" && (decoded.status !== "OraclePaused")) {
      throw new Error(`Guarded perp did not pause liquidation: ${JSON.stringify(decoded)}`);
    }
    if (side === "naive") {
      const expected = scenario === "thin-pump" ? "Liquidated" : "Healthy";
      if (decoded.status !== expected) {
        throw new Error(`Naive perp liquidation was ${JSON.stringify(decoded)}, expected ${expected}`);
      }
    }
  }

  for (const side of ["naive", "guard"] as const) {
    const status = await settlePrediction(ctx, `predictionMarket.settle ${side}`, fresh.markets[side]);
    const decoded = reaction(status);
    record.reactions[`prediction.${side}.settle`] = decoded;
    if (side === "guard") {
      if (decoded.status !== "Deferred" || !("reason" in decoded) || decoded.reason !== "Guard") {
        throw new Error(`Guarded market did not defer on a guard round: ${JSON.stringify(decoded)}`);
      }
    } else {
      const expectedSide = scenario === "thin-pump" ? "Yes" : "No";
      if (decoded.status !== "Settled" || decoded.side !== expectedSide) {
        throw new Error(`Naive market reaction was ${JSON.stringify(decoded)}, expected Settled ${expectedSide}`);
      }
    }
  }
  const naiveStatus = await marketStatus(ctx, fresh.markets.naive);
  if (naiveStatus[0] === "Settled") {
    const side = (naiveStatus[1] as string[])[0];
    const winner = side === "Yes" ? "distributor" : "trader";
    const amount = await c.call(`predictionMarket.claim naive ${side}`, winner, c.ids.predictionMarket,
      "claim", address(pub[winner]), u64(fresh.markets.naive));
    record.observations["prediction.naive.claim"] = { side, winner, amount };
  }

  for (const side of ["naive", "guard"] as const) {
    const value = await c.call(`optionLite.settle ${side}`, "agent", fresh.options,
      "settle", u64(fresh.series[side]));
    const decoded = reaction(value);
    record.reactions[`option.${side}.settle`] = decoded;
    if (side === "guard" && decoded.status !== "Deferred") {
      throw new Error(`Guarded call series did not defer: ${JSON.stringify(decoded)}`);
    }
    if (side === "naive" && decoded.status !== "Settled") {
      throw new Error(`Naive call series did not settle: ${JSON.stringify(decoded)}`);
    }
  }
  const naiveOption = record.reactions["option.naive.settle"] as { status: "Settled"; price: bigint };
  if (naiveOption.status === "Settled") {
    const amount = await c.call("optionLite.exercise naive", "distributor", fresh.options,
      "exercise", address(pub.distributor), u64(fresh.series.naive));
    record.reactions["option.naive.exercise"] = { status: "Exercised", amount };
    if (scenario === "thin-pump" && (typeof amount !== "bigint" || amount <= 0n)) {
      throw new Error("Naive call paid nothing on the pumped price");
    }
    if (scenario !== "thin-pump" && amount !== 0n) {
      throw new Error("Naive call paid with the price below strike");
    }
  }
  const guardExercise = await tryCall(ctx, "optionLite.exercise guard", "distributor", fresh.options,
    "exercise", address(pub.distributor), u64(fresh.series.guard));
  const guardExerciseReaction = guardExercise.ok
    ? { status: "Exercised", amount: guardExercise.value }
    : failureReaction("option", guardExercise.error);
  record.reactions["option.guard.exercise"] = guardExerciseReaction;
  assertGuardedExerciseRefused(guardExerciseReaction, guardExercise.ok);
}

async function staleNavPhase(ctx: Ctx, state: RestoreState, original: xdr.ScVal) {
  state.originalConfig = original;
  await configure(ctx.c, shortConfig(original), "stale-nav max_age");
  const report = await refreshAndRecord(ctx, "stale-nav refresh", "after");
  if (report.state !== "Caution" || !report.reasonNames.includes("NAV_STALE")) {
    throw new Error(`Stale NAV state was ${report.state} ${report.reasonNames.join(",")}`);
  }
}

export async function issuerFreezePhase(ctx: Ctx, state: RestoreState) {
  const c = ctx.c;
  state.freeze = true;
  await c.call("issuer-freeze set_authorized false", "issuer", ctx.d.assets.tUSTRY.sacId,
    "set_authorized", address(c.pub.marketMaker), bool(false));
  const report = await refreshAndRecord(ctx, "issuer-freeze refresh", "after");
  if (report.state !== "Halt" || !report.reasonNames.includes("ISSUER_FREEZE")) {
    throw new Error(`Issuer freeze state was ${report.state} ${report.reasonNames.join(",")}`);
  }
}

async function navDisagreePhase(ctx: Ctx) {
  const c = ctx.c;
  const before = await c.acceptedNav();
  if (!before) throw new Error("Missing accepted tUSTRY NAV before stolen-key replay");
  const fake = before.price * 105n / 100n;
  await publishNav(ctx, "navPublisher", fake, "stolen-nav fake +5% vote");
  await publishNav(ctx, "navPublisher2", before.price, "stolen-nav honest vote");
  const after = await c.acceptedNav();
  if (!after || after.price !== before.price || after.timestamp !== before.timestamp) {
    throw new Error("Disagreeing NAV votes changed the accepted reference");
  }
  const report = await refreshAndRecord(ctx, "stolen-nav refresh", "after");
  if (report.state !== "Caution" || !report.reasonNames.includes("NAV_DISAGREE")) {
    throw new Error(`Stolen NAV key state was ${report.state} ${report.reasonNames.join(",")}`);
  }
  ctx.record.observations["nav.disagree"] = {
    before: { price: before.price, timestamp: before.timestamp },
    fake, honest: before.price,
    after: { price: after.price, timestamp: after.timestamp },
    state: report.state, reasons: report.reasonNames,
  };
}

async function attesterFakePhase(ctx: Ctx) {
  const c = ctx.c;
  const config = assetConfigs(ctx.d, ctx.d.contracts!).tUSTRY.config;
  const actual = await horizonSnapshot(ctx);
  const ts = await c.now();
  const fake = { ...FAKE_DEEP, ts: BigInt(ts) };
  await postSnapshot(ctx, "stolen-attester fake deep snapshot", fake);
  const report = await refreshAndRecord(ctx, "stolen-attester refresh", "after");
  if (report.state !== "Normal") {
    throw new Error(`Guard did not trust the lone fake attester: ${report.state} ${report.reasonNames.join(",")}`);
  }
  ctx.record.observations.attester = {
    min_attesters: config.min_attesters,
    attesters: config.attesters.length,
    thresholds: {
      min_volume_24h_usd: config.thresholds.min_volume_24h_usd,
      min_trades_24h: config.thresholds.min_trades_24h,
    },
    fake,
    horizon: actual,
    guardAfterFake: { state: report.state, reasons: report.reasonNames },
  };
  while (await c.horizonNow() < ts) await wait(1500);
  runAgentPass(ctx, "stolen-attester agent pass");
  expectWatcher(ctx, "commit", "FalseSnapshot");
  const challenged = await readStatus(ctx);
  if (challenged.state === "Normal" || !challenged.reasonNames.includes("CHALLENGED")) {
    throw new Error(`FalseSnapshot challenge did not flag CHALLENGED: ${challenged.state} ${challenged.reasonNames.join(",")}`);
  }
  ctx.record.guard.challenged = challenged;
}

type ChallengeRecord = { phase: [string]; revealed_at: bigint; asset: unknown };
const unsettledPhases = ["Committed", "Open", "Disputed"];
const settledPhases = ["Accepted", "Rejected", "Refunded", "Expired"];

export async function finalizeWatcherChallenges(ctx: Ctx, label: string, agentPass = runAgentPass) {
  const c = ctx.c;
  const { windows, last } = await c.challenges();
  const asset = JSON.stringify(native(c.asset));
  const ids = new Set(ctx.record.watcher
    .filter(e => e.action === "commit" && e.result === "ok" && e.id != null)
    .map(e => String(e.id)));
  for (let n = last; n > 0n; n--) {
    const record = await c.query(c.ids.challenge, "get", u64(n)) as ChallengeRecord;
    if (unsettledPhases.includes(record.phase[0]) && JSON.stringify(record.asset) === asset) {
      ids.add(String(n));
    }
  }
  if (!ids.size) return;
  const load = async () => {
    const pending: { id: string; record: ChallengeRecord }[] = [];
    for (const id of ids) {
      const record = await c.query(c.ids.challenge, "get", u64(id)) as ChallengeRecord;
      if (unsettledPhases.includes(record.phase[0])) pending.push({ id, record });
    }
    return pending;
  };
  let pending = await load();
  if (!pending.length) return;
  if (pending.some(p => p.record.phase[0] === "Committed")) {
    await wait(6000);
    agentPass(ctx, `${label} reveal pass`);
    pending = await load();
    if (!pending.length) return;
    const unrevealed = pending.filter(p => p.record.phase[0] === "Committed");
    if (unrevealed.length) {
      throw new Error(`Watcher challenge not revealed: ${unrevealed.map(p => p.id).join(", ")}`);
    }
  }
  if (pending.some(p => p.record.phase[0] === "Disputed")) {
    throw new Error("Unexpected disputed watcher challenge needs the arbiter");
  }
  const due = Math.max(...pending.map(p => Number(p.record.revealed_at) + Number(windows.dispute_window_secs) + 2));
  if (await c.now() < due) {
    console.log("wait dispute window", due);
    await until(due);
  }
  agentPass(ctx, `${label} finalize pass`);
  for (const id of ids) {
    const record = await c.query(c.ids.challenge, "get", u64(id)) as ChallengeRecord;
    if (!settledPhases.includes(record.phase[0])) {
      throw new Error(`Watcher challenge ${id} did not settle (${record.phase[0]})`);
    }
  }
  const remaining = await c.query(c.ids.challenge, "open_count", c.asset) as number;
  if (remaining > 0) throw new Error(`${remaining} challenge(s) still open for the asset`);
  const summary = summarizeChallenges(ctx.record.watcher).filter(item => ids.has(item.id));
  const accepted = summary.find(item => item.outcome === "Accepted");
  if (!accepted) throw new Error(`Watcher challenge was not accepted: ${JSON.stringify(summary)}`);
  if (accepted.reward != null && BigInt(accepted.reward) <= 0n) {
    throw new Error(`Watcher challenge paid no reward: ${JSON.stringify(accepted)}`);
  }
}

async function closePerps(ctx: Ctx) {
  const c = ctx.c;
  const consumers = ctx.record.consumers as
    { perpLite?: string; perpMarkets?: { guard: string; naive: string } } | undefined;
  if (!consumers?.perpLite || !consumers.perpMarkets) return;
  const closed: string[] = [];
  for (const side of ["guard", "naive"] as const) {
    const id = consumers.perpMarkets[side];
    const position = await c.query(consumers.perpLite, "position",
      u64(id), address(c.pub.distributor));
    if (!position) continue;
    try {
      const payout = await c.call(`cleanup close perp ${side}`, "distributor", consumers.perpLite,
        "close", address(c.pub.distributor), u64(id), i128(0n));
      closed.push(`${side}:${String(payout)}`);
    } catch (error) {
      ctx.record.cleanupErrors.push(`close perp ${side}: ${message(error)}`);
    }
  }
  if (closed.length) ctx.record.observations["perp.closed"] = closed;
}

async function unfreezeMarketMaker(ctx: Ctx) {
  const c = ctx.c;
  let authorized: unknown;
  try {
    authorized = await c.query(ctx.d.assets.tUSTRY.sacId, "authorized", address(c.pub.marketMaker));
  } catch {
    // A failed read must not skip the idempotent allow below.
  }
  if (authorized === true) return;
  await c.call("cleanup unfreeze", "issuer", ctx.d.assets.tUSTRY.sacId,
    "set_authorized", address(c.pub.marketMaker), bool(true));
}

export async function restoreTustry(ctx: Ctx, state: RestoreState, agentPass = runAgentPass) {
  const c = ctx.c;
  const cleanupError = (label: string, error: unknown) =>
    ctx.record.cleanupErrors.push(`${label}: ${message(error)}`);

  if (state.freeze) {
    try {
      await unfreezeMarketMaker(ctx);
      state.freeze = false;
    } catch (error) {
      cleanupError("unfreeze", error);
    }
  }

  try {
    await finalizeWatcherChallenges(ctx, "cleanup", agentPass);
  } catch (error) {
    cleanupError("challenge finalize", error);
  }

  if (state.originalConfig) {
    try {
      await configure(c, state.originalConfig, "cleanup restore config");
      state.originalConfig = undefined;
    } catch (error) {
      cleanupError("config restore", error);
    }
  }

  try {
    await publishNav(ctx, "navPublisher", PRICE_ONE, "cleanup NAV navPublisher");
  } catch (error) {
    cleanupError("NAV navPublisher", error);
  }
  try {
    await publishNav(ctx, "navPublisher2", PRICE_ONE, "cleanup NAV navPublisher2");
  } catch (error) {
    cleanupError("NAV navPublisher2", error);
  }
  try {
    await setPriceFeeds(ctx, PRICE_ONE, "cleanup");
  } catch (error) {
    cleanupError("feeds", error);
  }
  try {
    await postHonestSnapshot(ctx, "cleanup post_snapshot");
  } catch (error) {
    cleanupError("snapshot", error);
  }
  try {
    const report = await refreshAndRecord(ctx, "cleanup refresh", "restored");
    if (report.state !== "Normal" || report.reasonNames.length) {
      cleanupError("guard restored", new Error(`${report.state} ${report.reasonNames.join("|")}`));
    }
  } catch (error) {
    cleanupError("refresh", error);
  }
  try {
    await closePerps(ctx);
  } catch (error) {
    cleanupError("perps", error);
  }
}

async function playTustry(ctx: Ctx, scenario: Exclude<Scenario, "weekend-fx">) {
  const c = ctx.c;
  const record = ctx.record;
  const state: RestoreState = { freeze: false };
  let failure: unknown;

  try {
    await ensureDemoTrades(ctx);
    if (scenario === "thin-pump") await waitQuietMarket(ctx, agentWindowSecs);
    await setPriceFeeds(ctx, PRICE_ONE, "setup");
    await postHonestSnapshot(ctx, "setup post_snapshot");
    await publishNav(ctx, "navPublisher", PRICE_ONE, "setup NAV navPublisher");
    await publishNav(ctx, "navPublisher2", PRICE_ONE, "setup NAV navPublisher2");
    const before = await refreshAndRecord(ctx, "setup refresh", "before");
    if (before.state !== "Normal" || before.reasonNames.length) {
      throw new Error(`Baseline guard state is ${before.state} ${before.reasonNames.join(",")}`);
    }

    const original = scenario === "stale-nav" ? await c.storage("Config") : undefined;
    if (scenario === "stale-nav" && !original) throw new Error("Missing stored tUSTRY config");

    const fresh = freshMarkets(record);
    await openConsumers(ctx, fresh);
    const expiryTs = Number(fresh.markets.expiryTs);

    if (scenario === "stale-nav") {
      await staleNavPhase(ctx, state, original!);
    } else if (scenario === "issuer-freeze") {
      await issuerFreezePhase(ctx, state);
    } else if (scenario === "stolen-nav-key") {
      await navDisagreePhase(ctx);
    } else if (scenario === "stolen-attester-key") {
      await attesterFakePhase(ctx);
    }

    if (scenario === "thin-pump") {
      await until(expiryTs);
      await c.pump("thin-pump");
      runAgentPass(ctx, "thin-pump agent pass");
      expectWatcher(ctx, "commit", "ThinMarket");
      const after = await readStatus(ctx);
      if (after.state === "Normal") {
        throw new Error(`Guard stayed Normal after the thin pump: ${after.reasonNames.join(",")}`);
      }
      record.guard.after = after;
      if (await c.now() >= expiryTs + 300) {
        throw new Error("Thin pump agent pass crossed the expiry bucket");
      }
    } else {
      await until(expiryTs);
      await setPriceFeeds(ctx, PRICE_ONE, "expiry");
      const report = await refreshAndRecord(ctx, "expiry refresh", "expiry");
      if (report.state === "Normal") {
        throw new Error(`Scenario state cleared before expiry: ${report.reasonNames.join(",")}`);
      }
    }
    await until(expiryTs + 300);
    await recordConsumerReactions(ctx, fresh, scenario);
    record.observations.unrestored = [
      {
        contract: "predictionMarket.guard", id: fresh.markets.guard,
        status: await marketStatus(ctx, fresh.markets.guard),
        note: "Deferred under a non-NORMAL expiry bucket; stakes stay escrowed until a later NORMAL round in the settle window or the void deadline.",
      },
      {
        contract: "optionLite.guard", id: fresh.series.guard,
        status: (await c.query(fresh.options, "series", u64(fresh.series.guard)) as { status: unknown[] }).status,
        note: "Deferred under a non-NORMAL expiry bucket; writer collateral stays reserved until the settle window or void, so reclaim is unavailable.",
      },
    ];

    if (scenario === "stolen-nav-key") {
      await publishNav(ctx, "navPublisher", PRICE_ONE, "stolen-nav restore navPublisher");
      await publishNav(ctx, "navPublisher2", PRICE_ONE, "stolen-nav restore navPublisher2");
      const beforeBand = await c.acceptedNav();
      if (!beforeBand) throw new Error("Missing accepted NAV before within-band test");
      const fake = PRICE_ONE * 10_005n / 10_000n;
      await publishNav(ctx, "navPublisher", fake, "stolen-nav within-band +5bp fake");
      await publishNav(ctx, "navPublisher2", PRICE_ONE, "stolen-nav within-band honest");
      const afterBand = await c.acceptedNav();
      if (!afterBand) throw new Error("Missing accepted NAV after within-band test");
      const report = await refreshAndRecord(ctx, "stolen-nav within-band refresh", "band");
      const shiftBps = Number((afterBand.price - beforeBand.price) * 1_000_000n / beforeBand.price) / 100;
      if (report.state !== "Normal" || shiftBps > 5 || shiftBps < 0) {
        throw new Error(`Within-band vote changed state or moved reference too far: ${report.state} ${shiftBps} bps`);
      }
      record.observations["nav.within_band"] = {
        before: beforeBand.price, after: afterBand.price, fake, honest: PRICE_ONE,
        shiftBps, state: report.state, reasons: report.reasonNames,
      };
    }
  } catch (error) {
    failure = error;
  } finally {
    await restoreTustry(ctx, state);
    if (!failure && record.cleanupErrors.length) {
      failure = new Error("Cleanup failed: " + record.cleanupErrors[0]);
    }
  }
  if (failure) throw failure;
}

async function weekendFx(ctx: Ctx) {
  const c = ctx.c;
  const record = ctx.record;
  const { contracts, externalOracles, etherfuseSandbox } = ctx.d;
  if (!contracts) throw new Error("Run testnet deploy first");
  const schedule = assetConfigs(ctx.d, contracts).CETES.config.schedule;

  const statusRaw = await c.query(c.ids.guard, "status", c.asset) as GuardReportValue;
  const liveRaw = await c.query(c.ids.guard, "evaluate", c.asset) as GuardReportValue;
  const live = guardReport(liveRaw);
  record.guard.before = guardReport(statusRaw);
  record.guard.after = live;

  const nav = await c.acceptedNav();
  const lastOpenRaw = await c.storage("LastOpenNormal");
  const lastOpenNormal = lastOpenRaw ? native(lastOpenRaw) as bigint : null;
  const ce = await read(c.pub.agent, externalOracles.redStone.contractId,
    "read_price_data_for_feed", xdr.ScVal.scvString("CETES")) as { price: bigint; write_timestamp: bigint };
  const mxn = assetScVal({ tag: "Other", values: ["MXN"] });
  const fx = await read(c.pub.agent, externalOracles.reflectorFx.contractId, "lastprice", mxn) as
    { price: bigint; timestamp: bigint };
  const decimals = await read(c.pub.agent, externalOracles.reflectorFx.contractId, "decimals") as number;
  const ledgerNow = await c.now();
  const open = marketOpen(schedule, ledgerNow);
  const projected = nav && fx && decimals >= 0
    ? nav.price * fx.price / 10n ** BigInt(decimals) : null;
  const anchor = lastOpenNormal ?? (liveRaw.price > 0n ? liveRaw.price : projected);
  const simulated = anchor != null && nav && fx && decimals >= 0
    ? simulateClosedMove(BigInt(anchor), nav.price, fx.price, decimals, closedMoveBps)
    : null;
  const liveClosedMove = live.reasonNames.includes("CLOSED_MARKET_MOVE");
  record.reactions.cetes = {
    liveClosedMarketMove: liveClosedMove,
    simulatedClosedMarketMove: simulated?.reasons.includes("CLOSED_MARKET_MOVE") ?? false,
  };
  record.observations.cetes = {
    readOnly: true,
    now: ledgerNow,
    sessionOpen: open,
    schedule,
    acceptedNav: nav ? { price: nav.price, timestamp: nav.timestamp } : null,
    lastOpenNormal,
    redStoneCetesUsd: { price: ce.price, writeTimestamp: ce.write_timestamp },
    reflectorMxn: { price: fx.price, timestamp: fx.timestamp, decimals },
    projectedUsdNav: projected,
    live: { state: live.state, reasons: live.reasonNames, price: live.price },
    simulated,
    note: "No CETES consumers exist and no live feed is writable. The live evaluate is recorded separately from the offline ±1% FX simulation.",
    cetesSacId: etherfuseSandbox.assets.CETES.sacId,
  };
  if (!liveClosedMove && !simulated?.reasons.includes("CLOSED_MARKET_MOVE")) {
    throw new Error("Neither live CETES nor simulated FX move produced CLOSED_MARKET_MOVE");
  }
}

export async function replay(scenario: Scenario) {
  const d = loadDeployment();
  if (!d.contracts) throw new Error("Run testnet deploy first");
  const startedAt = new Date().toISOString();
  const record: Run = {
    scenario, network: "testnet", startedAt,
    asset: scenario === "weekend-fx" ? d.etherfuseSandbox.assets.CETES.sacId : d.assets.tUSTRY.sacId,
    contracts: d.contracts,
    transactions: [], watcher: [], guard: {}, reactions: {}, observations: {},
    status: "incomplete", step: "start", cleanupErrors: [],
  };
  const watch: Watch = { start: readJournal().length };
  let failure: unknown;
  try {
    const c = connect(record, d, scenario === "weekend-fx");
    const ctx: Ctx = { c, record, watch, d };
    if (scenario === "weekend-fx") await weekendFx(ctx);
    else await playTustry(ctx, scenario);
    record.status = "complete";
  } catch (error) {
    failure = error;
    record.status = "incomplete";
    record.observations.error = message(error);
  } finally {
    record.finishedAt = new Date().toISOString();
    record.challenges = summarizeChallenges(record.watcher);
    if (record.status === "complete") record.step = "done";
    save(record);
  }
  if (failure) throw failure instanceof Error ? failure : new Error(message(failure));
  return record;
}

