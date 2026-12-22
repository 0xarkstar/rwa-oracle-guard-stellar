import type { guardReport, marketOpen } from "../attack/plan.js";
import { decimal, scale, token } from "../deploy/plan.js";
import type { capital } from "./market.js";
import { navPools, type NavPool } from "./navPlan.js";
import type { outcome, Pool } from "./result.js";

type Report = ReturnType<typeof guardReport>;
export type Loan = { status: "Borrowed" | "Refused" | "Unknown"; transaction: string; error?: string };
type Seen = { oracle: string; report?: Report; price: bigint | null; loan?: Loan };

export const accountsText = "Every account in this run belongs to this project: attacker, lender, borrower, maker and reporter. " +
  "The attacker's tUSTRY and tUSDC are mock tokens that our issuer supplied.";
export const feedsText = "sdexFeed and secondaryFeed are mocks of this project. Our agent normally writes the trade price to the first " +
  "and a price next to the NAV to the second. In this run this script writes the tUSTRY price to both. The transactions \"reporter sdexFeed\" and " +
  "\"reporter secondaryFeed\" carry the volume-weighted SDEX trade price of the last 300 s, standing for two oracles that copy " +
  "one thin market. The \"reporter post_snapshot\" transactions carry the volume and number of trades of the last 24 h and the depth of the order book, not a price. " +
  "\"setup sdexFeed set_sep\", \"setup secondaryFeed set_sep\", \"cleanup sdexFeed set_sep\" and " +
  "\"cleanup secondaryFeed set_sep\" carry a fixed 1.00.";

// Only a known outcome of all three requests allows the honest loan. Without one, a new run can use the same pools.
export const answered = (loans: Partial<Record<NavPool, Loan>>) =>
  navPools.every(name => loans[name] && loans[name].status !== "Unknown");

// A step that failed and then succeeded, as after a resource limit, is done.
export function failures(transactions: { step: string; successful: boolean }[]) {
  const failed: string[] = [];
  const repeated: string[] = [];
  transactions.forEach(({ step, successful }, i) => {
    if (successful) return;
    const later = transactions.slice(i + 1).some(t => t.step === step && t.successful);
    (later ? repeated : failed).push(step);
  });
  return { failed, repeated };
}

// What the contract code says must happen. The run records what did happen either way.
export function deviations(seen: Record<NavPool, Pick<Seen, "report" | "loan">>) {
  const { oneFeed, severalFeeds, withNav } = seen;
  const wrong: string[] = [];
  const reasons = (r?: Report) => r?.reasonNames.join(",") || "no reason";
  for (const name of navPools) {
    const { loan } = seen[name];
    if (!loan) wrong.push(`No loan was requested from ${name}`);
    else if (loan.status === "Unknown") wrong.push(`The outcome of the loan request to ${name} is not known`);
  }
  if (oneFeed.loan?.status === "Refused") wrong.push("The pool with one feed refused");
  if (severalFeeds.report?.state !== "Normal" || severalFeeds.report.reasons) {
    wrong.push(`The guard without NAV was ${severalFeeds.report?.state} (${reasons(severalFeeds.report)})`);
  }
  if (severalFeeds.loan?.status === "Refused") wrong.push("The pool with several feeds refused");
  const names = withNav.report?.reasonNames ?? [];
  if (withNav.report?.state !== "Halt" || !names.includes("NAV_DEVIATION") || names.includes("DISPERSION")) {
    wrong.push(`The guard with NAV was ${withNav.report?.state} (${reasons(withNav.report)})`);
  }
  if (withNav.loan?.status === "Borrowed") wrong.push("The pool of the guard with NAV lent");
  return wrong;
}

const titles: Record<NavPool, string> = {
  oneFeed: "One feed", severalFeeds: "Several feeds, no NAV", withNav: "Several feeds and the NAV",
};

type Schedule = Parameters<typeof marketOpen>[0];
// The result needs the open session, so the record says so.
function marketHours({ schedule, requestedAt, open }: { schedule: Schedule; requestedAt: number; open: boolean }) {
  const time = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].filter((_, i) => schedule.weekday_mask & (1 << i));
  return {
    days, opensUtc: time(schedule.open_minute), closesUtc: time(schedule.close_minute),
    loansRequestedAt: new Date(requestedAt * 1000).toISOString(), open,
    note: `The loans were requested ${open ? "inside" : "outside"} the token's market hours. Outside them the guard without NAV ` +
      "does not pass a price like the attacker's on either: it raises CLOSED_MARKET_MOVE and serves its last normal price if that is " +
      "at most an hour old, otherwise no price. What the NAV adds shows inside them.",
  };
}

// Everything a page needs, with amounts as decimal text. After an interrupted run the unknown parts are null.
export function navSummary({ seen, before, after, result, attackPrice, nav, requested, honestLoan, session, thresholds }: {
  seen: Record<NavPool, Seen>; before: Record<NavPool, Pool>; after?: Record<NavPool, Pool>;
  result?: ReturnType<typeof outcome<NavPool>> & { capital: ReturnType<typeof capital> };
  attackPrice: bigint; nav: bigint; requested: bigint; honestLoan?: { transaction: string; amount: bigint };
  session: Parameters<typeof marketHours>[0]; thresholds: { min_volume_24h_usd: bigint; min_trades_24h: number };
}) {
  return {
    asset: "tUSTRY", loanAsset: "CETES", nav: decimal(nav), attackPrice: decimal(attackPrice),
    accounts: accountsText, feeds: feedsText, marketHours: marketHours(session),
    pools: navPools.map(key => {
      const { oracle, report, price, loan } = seen[key];
      return {
        key, title: titles[key], oracle,
        state: report?.state ?? null, reasons: report?.reasonNames ?? [], median: report?.median == null ? null : decimal(report.median),
        priceServed: price === null ? null : decimal(price),
        loan: loan ? { requestedCETES: decimal(requested, token), ...loan } : null,
        CETES: { before: decimal(before[key].held.CETES, token), after: after ? decimal(after[key].held.CETES, token) : null },
        lenderLoss: result ? { CETES: result[key].lenderLossCETES, usd: result[key].lenderLossUsd } : null,
      };
    }),
    thinMarketRaised: navPools.some(key => seen[key].report?.reasonNames.includes("THIN_MARKET")),
    thinMarketLimits: { volume24hUsd: decimal(thresholds.min_volume_24h_usd), trades24h: thresholds.min_trades_24h },
    attacker: result ? { capitalTUSDC: result.capital.total, ...result.attacker } : null,
    honestLoan: honestLoan
      ? { pool: "withNav" as const, CETES: decimal(honestLoan.amount, token), transaction: honestLoan.transaction } : null,
    deviations: deviations(seen),
  };
}
export const attackPriceOf = ({ n, d }: { n: number; d: number }) => scale * BigInt(n) / BigInt(d);
