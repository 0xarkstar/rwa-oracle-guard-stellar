import { Asset as Token, Horizon } from "@stellar/stellar-sdk";
import { reasons } from "../../shared/guard.js";
import { Challenges } from "./challenges.js";
import type { AcceptedNav, Client, Prediction } from "./client.js";
import { settings } from "./config.js";
import { liveFindings, marketFindings, navFindings, snapshotFindings, type Finding, type Price } from "./detect.js";
import { readMarket } from "./market.js";
import { scheduledNav } from "./schedule.js";
import { Journal } from "./state.js";
import type { Asset } from "./wire.js";

export function refreshDue(journal: Journal, a: Asset, now: number) {
  return !journal.events.some(e => e.action === "refresh" && e.result === "ok" &&
    e.asset?.[0] === a[0] && e.asset[1] === a[1] && e.bucket === Math.floor(now / 300));
}

export function settleDue(market: Prediction, now: bigint) {
  const [status] = market.status;
  return (status === "Open" || status === "Deferred") && now >= market.spec.expiry_ts;
}

function navHistory(journal: Journal, asset: Asset, current: AcceptedNav) {
  const history = journal.events.filter(e => e.nav && e.asset?.[0] === asset[0] && e.asset[1] === asset[1]);
  const prior = history.reverse().find(e => BigInt(e.nav!.timestamp) < current.timestamp)?.nav;
  if (!history.some(e => BigInt(e.nav!.timestamp) === current.timestamp)) {
    journal.log({ role: "watcher", action: "observe_nav", asset,
      nav: { price: String(current.price), timestamp: String(current.timestamp),
        low: current.low.toString(), high: current.high.toString() } });
  }
  if (prior) return { price: BigInt(prior.price), timestamp: BigInt(prior.timestamp) };
}

export async function pass(client: Client, journal: Journal, options = settings()) {
  const challenges = new Challenges(client, journal, options.maxBond);
  const { assets, sdexFeed, secondaryFeed } = client.ids;
  const horizon = new Horizon.Server(client.ids.horizonUrl);
  const base = new Token("tUSTRY", assets.tUSTRY.issuer);
  const counter = new Token("tUSDC", assets.tUSDC.issuer);
  const marketAt = (time: bigint) => readMarket(horizon, base, counter, Number(time), options.window);
  const now = async () => BigInt((await client.server.getLatestLedger()).closeTime);

  let failed = false;
  async function step(role: "keeper" | "watcher" | "reporter", action: string,
    task: () => Promise<void>, asset?: Asset) {
    try {
      await task();
    } catch {
      failed = true;
      journal.log({ role, action, asset: asset ?? null }, "error");
    }
  }

  await step("keeper", "challenges", () => challenges.keep());
  const registered = await client.assets();
  const guarded = new Map(registered.map(a => [a, new Map<bigint, Prediction>()]));
  const independent = new Map<bigint, Prediction>();
  for (const entry of client.ids.markets) {
    await step("keeper", "check_market", async () => {
      const id = BigInt(typeof entry === "object" ? entry.id : entry);
      const market = await client.market(id);
      if (market.status[0] === "Settled" || market.status[0] === "Void") return;
      const { asset, oracle_kind, oracle } = market.spec;
      const local = oracle_kind[0] === "Guard" && oracle === client.ids.guard &&
        registered.find(a => a[0] === asset[0] && a[1] === asset[1]);
      // Even without a refreshable asset, the contract can void an expired market.
      const group = local ? guarded.get(local)! : independent;
      group.set(id, market);
    });
  }

  async function settle(id: bigint, market: Prediction, ts: bigint) {
    if (!settleDue(market, ts)) return false;
    const bucket = ts / market.resolution;
    // A confirmation can land in the next bucket. Failed attempts have no receipt.
    if (journal.events.some(e => e.action === "settle" && e.id === String(id) &&
      (e.bucket === Number(bucket) || (e.ledgerTs !== undefined && BigInt(e.ledgerTs) / market.resolution >= bucket)))) {
      return false;
    }
    const asset = market.spec.asset;
    await step("keeper", "check_market", async () => {
      await journal.send({ role: "keeper", action: "settle", asset, id: String(id), bucket: Number(bucket) },
        () => client.settle(id));
    }, asset);
    return true;
  }

  // Retain pre-write observations, but read live state and run detectors only after refreshes.
  const checks: (() => Promise<void>)[] = [];
  const refreshAttempts = new Set<Asset>();
  for (const a of registered) {
    function watch(action: string, detect: () => Finding[] | Promise<Finding[]>) {
      checks.push(() => step("watcher", action, async () => {
        for (const f of await detect()) await step("watcher", "challenge", () => challenges.file(a, f), a);
      }, a));
    }

    watch("check_live", async () => {
      if (!refreshAttempts.has(a)) return [];
      const [stored, live] = await Promise.all([client.status(a), client.evaluate(a)]);
      return liveFindings(stored, live);
    });

    await step("reporter", "check_inputs", async () => {
      const { config, nav, pending, pendingBounds, previous, latest, snapshots, posted } = await client.inputs(a);
      const limits = config.nav;
      if (nav && limits) {
        const compare = (from: Price, to: Price) =>
          navFindings(from, to, limits.expected_daily_accrual_bps, limits.jump_tolerance_bps);
        watch("check_nav", () => {
          const prior = navHistory(journal, a, nav);
          return previous && latest ? compare(previous, latest) : prior ? compare(prior, nav) : [];
        });
        if (pending) watch("check_pending_nav", async () => {
          const { anchor, latest, current } = await pendingBounds();
          const findings = compare(anchor, current);
          return findings.length ? findings : compare(latest, current);
        });
      }

      const source = (feed: string) => config.sources.find(({ source: [tag, data] }) =>
        tag === "Sep40" && data.contract === feed)?.source[1].asset;
      const sdex = source(sdexFeed);
      if (!sdex && a[1] !== assets.tUSTRY.sacId && a[1] !== "tUSTRY") return;
      const [rpcTime, root] = await Promise.all([now(), horizon.root()]);
      const horizonTime = BigInt(Date.parse(root.history_latest_ledger_closed_at) / 1000);
      const ts = horizonTime < rpcTime ? horizonTime : rpcTime;
      const market = await marketAt(ts);
      const depths = new Map<string, bigint | undefined>();
      for (const report of Object.values(snapshots ?? {})) depths.set(String(report.ts), undefined);
      let recent: typeof journal.events[number] | undefined;
      let beforeWindow: typeof recent;
      for (const e of journal.events) {
        if (e.action !== "post_snapshot" || e.result !== "ok" || e.asset?.[0] !== a[0] || e.asset[1] !== a[1]) continue;
        if (e.observed && e.depth && depths.has(e.observed)) depths.set(e.observed, BigInt(e.depth));
        // The confirmation time bounds when the book was read even if Horizon lagged.
        if (e.mid && e.ledgerTs !== undefined && e.ledgerTs < Number(ts)) {
          recent ??= e;
          if (e.ledgerTs < Number(ts) - options.window) beforeWindow = e;
        }
      }
      const priorBook = beforeWindow ?? (!market.trades.length ? recent : undefined);
      const previousMid = priorBook?.mid ? BigInt(priorBook.mid) : undefined;
      const previousQuotes = priorBook?.quotes && {
        bid: BigInt(priorBook.quotes.bid), ask: BigInt(priorBook.quotes.ask),
      };
      const observations = new Map([[ts, market.snapshot]]);
      for (const [attester, reported] of Object.entries(snapshots ?? {})) {
        if (reported.ts > ts) continue;
        watch("check_snapshot", async () => {
          const time = reported.ts;
          const own = observations.get(time) ?? (await marketAt(time)).snapshot;
          observations.set(time, own);
          const depth = depths.get(String(time));
          return snapshotFindings(reported, { ...own, depth_usd: depth ?? own.depth_usd },
            options.tolerance, time === horizonTime || depth !== undefined, attester);
        });
      }
      watch("check_market", () =>
        marketFindings(market, options.move, options.volume, options.accounts, nav?.price, previousMid, previousQuotes));
      if (posted && posted.ts > ts) return;

      // The demo feed keeps only its last sample. Try settlement before a
      // later bucket's quote overwrites a possible expiry price.
      if (market.price) {
        for (const [id, prediction] of independent) {
          const { spec, resolution } = prediction;
          if (spec.oracle_kind[0] !== "Sep40Only" || spec.oracle !== sdexFeed) continue;
          if (ts / resolution > spec.expiry_ts / resolution) {
            await settle(id, prediction, await now());
            independent.delete(id);
          }
        }
      }

      const reporter = { role: "reporter" as const, asset: a };
      const feeds = [
        { id: sdexFeed, action: "set_sdex", price: market.price },
        { id: secondaryFeed, action: "set_mock_secondary",
          price: scheduledNav(ts) * (10_000n + options.spread) / 10_000n },
      ];
      for (const { id, action, price } of feeds) {
        if (!price) journal.log({ ...reporter, action }, "no_price");
        else await step("reporter", action, () => journal.send({ ...reporter, action },
          () => client.set_sep(id, source(id) ?? a, { price, timestamp: ts })), a);
      }
      await journal.send({ ...reporter, action: "post_snapshot", observed: String(ts),
        quotes: market.book && { bid: String(market.book.quotes.bid), ask: String(market.book.quotes.ask) },
        mid: market.mid?.toString(), depth: String(market.snapshot.depth_usd) },
        () => client.post_snapshot(a, market.snapshot));
    }, a);
  }

  for (const [a, markets] of guarded) {
    await step("keeper", "check_refresh", async () => {
      let ts = await now();
      if (refreshDue(journal, a, Number(ts))) {
        // The refresh may land on the expiry ledger or cross a bucket boundary.
        ts = await journal.send({ role: "keeper", action: "refresh", asset: a }, async () => {
          refreshAttempts.add(a);
          const receipt = await client.refresh(a);
          return { ...receipt, value: BigInt(receipt.ts) };
        });
      }
      let submitted = false;
      for (const [id, market] of markets) {
        // A previous settlement may have crossed this market's expiry.
        if (submitted) ts = await now();
        submitted = await settle(id, market, ts);
        if (!submitted) continue;
        const { spec, resolution } = market;
        if (spec.expiry_ts / resolution >= ts / resolution) continue;
        await step("watcher", "check_round", async () => {
          const round = await client.round_at(a, spec.expiry_ts);
          journal.log({ role: "watcher", action: "expiry_round", asset: a, id: String(id),
            observed: String(spec.expiry_ts), round, reasonNames: round ? reasons(round.reasons) : undefined });
        }, a);
      }
    }, a);
  }

  for (const check of checks) await check();

  for (const [id, market] of independent) {
    await step("keeper", "check_market", async () => {
      await settle(id, market, await now());
    }, market.spec.asset);
  }
  await step("keeper", "check_balance", async () => {
    const amount = await client.claimable();
    if (amount > 0n) await journal.send({ role: "keeper", action: "withdraw", amount }, () => client.withdraw());
  });
  if (failed) throw new Error("Pass incomplete");
}
