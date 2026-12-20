import { decodeReasons } from "../deploy/guardConfig.js";

const attacks = {
  "thin-pump": "maker reprices demo asks, trader buys 0.1 tUSTRY at 1.20, maker restores asks atomically. Watch for ThinMarket",
  "stale-nav": "stop both publishers, wait past NAV max_age_secs, refresh for CAUTION NAV_STALE",
  "stolen-nav-key": "publish_nav +5% and honest vote, verify NAV_DISAGREE and unchanged reference, test lone +5 bp vote",
  "stolen-attester-key": "post_snapshot with inflated volume, trades and depth. Record min_attesters and watch for FalseSnapshot",
  "issuer-freeze": "issuer calls SAC set_authorized(marketMaker, false), refresh for HALT ISSUER_FREEZE",
  "weekend-fx": "evaluate CETES with RedStone and Reflector MXN. If needed simulate CLOSED_MARKET_MOVE with shifted FX",
};
export type Scenario = keyof typeof attacks;
export const scenarios = Object.keys(attacks) as Scenario[];
export const minutes = 8;
export const shortAge = 120n;
export const agentWindowSecs = 300;
export const closedMoveBps = 50;

export function plan(name: Scenario): string[] {
  if (name === "weekend-fx") return [
    attacks[name],
    "Read CETES guard status and live evaluate; record whether the live report has CLOSED_MARKET_MOVE",
    "Read the published mock CETES NAV, RedStone CETES/USD quote and Reflector USD/MXN quote with decimals",
    "Outside CETES hours, keep the live report and a simulated ±1% FX move as separate observations; no CETES consumers or on-chain feed edits",
    "No transactions and no demo state to restore",
  ];
  const steps = [
    attacks[name],
    "Renew the two demo tUSTRY/tUSDC trades when the 24h Horizon snapshot is thin",
    ...(name === "thin-pump" ? [`Wait until the last SDEX trade is older than the ${agentWindowSecs}s agent window`] : []),
    "marketMaker: sdexFeed.set_sep and secondaryFeed.set_sep tUSTRY at 1.00",
    "attester: guard.post_snapshot tUSTRY from the 24h Horizon snapshot",
    "navPublisher and navPublisher2: guard.publish_nav tUSTRY at 1.00, then guard.refresh (Normal)",
    `deploy --markets --expiry-mins ${minutes}: create fresh Guard/Sep40Only prediction markets and call series`,
    "distributor: perpLite.open 10x short on guard and naive markets; optionLite.buy 10 units on both series",
    "distributor: predictionMarket.bet Yes 5 tUSDC and trader bet No 1 tUSDC on both markets before close",
  ];
  if (name === "stale-nav") {
    steps.push(`admin: guard.set_asset tUSTRY with nav.max_age_secs=${shortAge}; wait timelock; agent: guard.execute Configure(tUSTRY)`);
    steps.push("agent: guard.refresh after the accepted NAV ages past 120s (expect Caution NAV_STALE)");
  } else if (name === "issuer-freeze") {
    steps.push("issuer: SAC set_authorized(marketMaker, false)");
    steps.push("agent: guard.refresh (expect Halt ISSUER_FREEZE)");
  } else if (name === "stolen-nav-key") {
    steps.push("navPublisher (stolen) publishes NAV +5%; navPublisher2 publishes honest NAV: quorum disagrees, record accepted NAV unchanged and refresh Caution NAV_DISAGREE");
  } else if (name === "stolen-attester-key") {
    steps.push("attester (stolen): guard.post_snapshot with a fake deep snapshot (1,000,000 USD volume, 10,000 trades, 50 traders, 100,000 USD depth) while SDEX is thin");
    steps.push("Record min_attesters and guard state after the fake snapshot (Normal with one trusted attester)");
    steps.push("Run watcher agent pass: it reports the real snapshot and files FalseSnapshot; challenge flag gives Caution CHALLENGED");
  }
  if (name === "thin-pump") {
    steps.push("Wait until the fresh market expiry bucket starts");
    steps.push("trader: buy 0.1 tUSTRY at 1.20 on the thin SDEX market in one transaction that restores the maker asks");
    steps.push("watcher agent: npm --prefix agent run once; reporter sets sdexFeed from the pumped VWAP and refreshes guard, watcher files ThinMarket");
  } else {
    steps.push("At the expiry bucket start: set both mock feeds fresh at 1.00 and refresh with the scenario state active");
  }
  steps.push("Wait until the expiry bucket closes");
  steps.push("perps: liquidate the paired short on guard (expect pause) and naive (expect liquidation or Healthy)");
  steps.push("prediction markets: settle naive and guard; claim the winning naive side");
  steps.push("calls: settle naive and exercise; settle guard (expect deferral) and show exercise refused");
  if (name === "stolen-nav-key") {
    steps.push("After consumer reactions: restore two honest votes, then publish a +5 bp fake with an honest vote inside nav_agree_bps and record state Normal with reference shift <= 5 bps");
  }
  if (name === "thin-pump" || name === "stolen-attester-key") {
    steps.push("Wait 300s dispute window and run watcher agent pass to finalize the watcher challenge and withdraw bond + reward");
  }
  if (name === "stale-nav") {
    steps.push("admin: guard.set_asset original config, wait timelock, execute");
  }
  if (name === "issuer-freeze") {
    steps.push("issuer: SAC set_authorized(marketMaker, true)");
  }
  steps.push("Restore sdexFeed/secondaryFeed at 1.00, honest snapshot and both NAV votes at 1.00, guard.refresh Normal");
  steps.push("Close open perp positions; note the deferred guarded market/series left on-chain");
  steps.push("Record guard before/after/restored reports, watcher events, consumer reactions and cleanup notes");
  steps.push("Write runs/<scenario>-<ts>.json and update the README Attack replays marker");
  return steps;
}

export type GuardReportValue = {
  state: [string] | string;
  reasons: number;
  price: bigint;
  nav_usd: bigint | null;
  median: bigint | null;
  sources_fresh: number;
  sources_total: number;
  timestamp: bigint;
  [key: string]: unknown;
};

export function guardReport(r: GuardReportValue) {
  return {
    ...r,
    state: Array.isArray(r.state) ? String(r.state[0]) : String(r.state),
    reasonNames: decodeReasons(Number(r.reasons)),
  };
}

type Reaction =
  | { status: "Deferred"; reason?: string; reasons?: string[] }
  | { status: "Settled"; side?: "Yes" | "No"; price: bigint }
  | { status: "Void" }
  | { status: "OraclePaused" }
  | { status: "Liquidated"; fee: bigint };

export function reaction(value: unknown): Reaction {
  if (!Array.isArray(value) || value.length === 0 || typeof value[0] !== "string") {
    throw new Error("Missing consumer result");
  }
  const [status, detail, price] = value;
  switch (status) {
    case "Deferred": {
      if (detail === undefined) return { status };
      if (Array.isArray(detail) && typeof detail[0] === "string") {
        if (detail[0] === "Guard" && typeof detail[1] === "number") {
          return { status, reason: "Guard", reasons: decodeReasons(detail[1]) };
        }
        if (["MissingPrice", "MissingStatus", "WrongBucket"].includes(detail[0])) {
          return { status, reason: detail[0] };
        }
      }
      break;
    }
    case "Settled": {
      if (typeof detail === "bigint") return { status, price: detail };
      if (Array.isArray(detail) && ["Yes", "No"].includes(detail[0]) && typeof price === "bigint") {
        return { status, side: detail[0] as "Yes" | "No", price };
      }
      break;
    }
    case "Void":
      return { status };
    case "Err":
      if (Array.isArray(detail) && detail[0] === "OraclePaused") return { status: "OraclePaused" };
      break;
    case "Paid":
      if (typeof detail === "bigint") return { status: "Liquidated", fee: detail };
      break;
  }
  throw new Error("Unexpected consumer result");
}

const contractErrors = {
  perp: {
    1: "NotAdmin", 2: "InvalidSpec", 3: "UnknownMarket", 4: "InvalidAmount", 5: "PositionExists",
    6: "NoPosition", 7: "MissingPrice", 8: "OraclePaused", 9: "Healthy", 10: "InsufficientVault",
    11: "PayoutBelowMinimum",
  },
  option: {
    1: "Unauthorized", 2: "InvalidSpec", 3: "UnknownSeries", 4: "Closed", 5: "InvalidUnits",
    6: "TooEarly", 7: "Finalized", 8: "NotFinal", 9: "NoUnits", 10: "AlreadyReclaimed",
  },
  prediction: {
    1: "InvalidSpec", 2: "UnknownMarket", 3: "Closed", 4: "InvalidAmount", 5: "TooEarly",
    6: "Finalized", 7: "NotFinal", 8: "AlreadyClaimed", 9: "NoPayout",
  },
} as const;
export type ConsumerContract = keyof typeof contractErrors;

export function failureReaction(contract: ConsumerContract, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(message) ?? /contract error[^0-9]*(\d+)/i.exec(message);
  const name = match ? (contractErrors[contract] as Record<number, string | undefined>)[Number(match[1])] : undefined;
  if (name) return { status: name };
  return { status: "Error", error: message.replace(/\s+/g, " ").slice(0, 200) };
}

export function assertGuardedExerciseRefused(decoded: { status?: string; [key: string]: unknown }, exercised: boolean) {
  if (exercised || decoded.status !== "NotFinal") {
    throw new Error(`Guarded call exercise did not defer: ${exercised ? "Exercised" : JSON.stringify(decoded)}`);
  }
}

export function simulateClosedMove(anchor: bigint, navMxn: bigint, fx: bigint, decimals: number, limit: number) {
  if (anchor <= 0n || navMxn <= 0n || fx <= 0n || !Number.isInteger(decimals) || decimals < 0) {
    throw new Error("Invalid closed-move inputs");
  }
  const projected = navMxn * fx / 10n ** BigInt(decimals);
  const shiftedFx = fx * (projected >= anchor ? 101n : 99n) / 100n;
  const median = navMxn * shiftedFx / 10n ** BigInt(decimals);
  const delta = median > anchor ? median - anchor : anchor - median;
  return {
    anchor, navMxn, shiftedFx, median, limitBps: limit,
    reasons: delta > anchor * BigInt(limit) / 10000n ? ["CLOSED_MARKET_MOVE"] : [],
  };
}

type Schedule = { always_open: boolean; weekday_mask: number; open_minute: number; close_minute: number };

export function marketOpen(schedule: Schedule, now: number) {
  if (schedule.always_open) return true;
  const weekday = (Math.floor(now / 86_400) + 3) % 7;
  const minute = Math.floor((now % 86_400) / 60);
  const { weekday_mask, open_minute: open, close_minute: close } = schedule;
  if (open > close && minute < close) return (weekday_mask & (1 << ((weekday + 6) % 7))) !== 0;
  return (weekday_mask & (1 << weekday)) !== 0 && minute >= open && (open > close || minute < close);
}
