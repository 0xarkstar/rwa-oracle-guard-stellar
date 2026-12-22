import { chainEvents } from "./chainEvents";
import { assetCode, deployment } from "./deployment";
import { bucketSecs, decimal, token, usd } from "./format";
import type { GuardState } from "./live";
import type { GuardView, Lane, Outcome, Replay, Step } from "./replay";
import type { GuardReport, Run } from "./runs";
import times from "./tx-times.json";

export type Amount = { amount: string; token: string };
export type BlendOutcome = Outcome & {
  blend: {
    // What the attacker's wallet gained and gave up, and the difference at the restored guard's prices.
    attacker: { gained: Amount; spent: Amount[]; net: Amount };
    // Debt above the honest value of the collateral, before any backstop auction.
    lenderLoss: Amount & { usd: string };
    guardedLoss: Amount & { usd: string };
  };
};
export type BlendReplay = Replay & { scenario: "blend-pool"; outcome: BlendOutcome };
export const isBlendReplay = (r: Replay): r is BlendReplay => r.scenario === "blend-pool";

type Side = "guard" | "naive";
type Quote = { price: string; timestamp: string } | null;
type Oracles = Record<Side, { tUSTRY: Quote; CETES: Quote }>;
type Reserve = { config: Record<string, unknown>; data: { last_time: string } };
type Pool = {
  attacker: { collateral: Record<string, string> }; lender: { supply: Record<string, string> };
  reserves: { tUSTRY: Reserve; CETES: Reserve }; held: { tUSTRY: string; CETES: string };
};
type Loss = { lenderLossCETES: string; lenderLossUsd: string };
type BlendRun = Omit<Run, "reactions" | "observations"> & {
  positions: { before: Record<Side, Pool>; after: Record<Side, Pool> };
  reactions: {
    "naive.borrow": { amount: string };
    "guard.borrow": { error: string; transaction: { hash: string; trace: { call?: string; returned?: unknown; error?: string }[] } };
    "guard.honestBorrow": { amount: string };
  };
  observations: { oraclesDuringAttack: Oracles };
  result: {
    attacker: { tUSTRY: string; tUSDC: string; CETES: string; netUsd: string };
    naive: Loss; guard: Loss;
  };
};

const names = { guard: "guarded", naive: "naive" };
const exact = (text: string) => text.replace(/\.?0+$/, "");
const plain = (text: string) => exact(text).replace(/^-/, "");
const loss = ({ lenderLossCETES, lenderLossUsd }: Loss) =>
  ({ amount: plain(lenderLossCETES), token: "CETES", usd: plain(lenderLossUsd) });

function view(r: GuardReport): GuardView {
  return {
    state: r.state as GuardState, reasons: r.reasonNames, price: usd(r.price),
    nav: r.nav_usd === null ? null : usd(r.nav_usd), median: r.median === null ? null : usd(r.median),
    roundTs: Number(r.timestamp),
  };
}

function timed(hash: string) {
  const time = (times as Record<string, { ledger: number; ts: number }>)[hash];
  if (!time) throw new Error(`No ledger time for ${hash}. Run npm --prefix web run tx-times`);
  return { ...time, tx: hash };
}

// The lender paid in during setup, before the run. A later pair repeats the same step names.
function funding(run: BlendRun, side: Side, startedAt: number): Step {
  const paid = deployment.blend.setup.filter(s => s.step === `lender supplies CETES ${side}`)
    .map(s => timed(s.hash)).filter(s => s.ts < startedAt).at(-1);
  if (!paid) throw new Error(`No lender deposit for the ${side} pool`);
  return {
    ...paid, title: `Lender funds the ${names[side]} Blend pool`, lane: side, phase: "setup", guard: null,
    facts: { "Deposit (CETES)": token(run.positions.before[side].lender.supply[1]) },
  };
}

function comparison({ positions: { before } }: BlendRun): Step {
  const terms = (pool: Pool) => JSON.stringify([
    pool.attacker, pool.lender, pool.held, pool.reserves.tUSTRY.config, pool.reserves.CETES.config]);
  if (terms(before.guard) !== terms(before.naive)) throw new Error("The pools did not start equal");
  const { held, reserves } = before.guard;
  const percent = (value: unknown) => decimal(String(value), 5) + "%";
  return {
    ts: Number(reserves.CETES.data.last_time), ledger: null, tx: null,
    title: "Both pools read: same balances and settings, different oracle", lane: "guard", phase: "run", guard: null,
    facts: {
      "CETES in each pool": token(held.CETES), "tUSTRY in each pool": token(held.tUSTRY),
      "Collateral factor": percent(reserves.tUSTRY.config.c_factor), "Liability factor": percent(reserves.CETES.config.l_factor),
    },
  };
}

// The transaction in which the guard changed state. Its event carries no price.
function change(hash: string): GuardView | undefined {
  const event = chainEvents.find(e => e.tx === hash && e.event === "state_changed");
  if (event?.event !== "state_changed") return;
  const { state, reasons, roundTs } = event;
  return { state, reasons, price: null, nav: null, median: null, roundTs };
}

type Told = { title: string; lane: Lane; facts?: Record<string, string>; guard?: GuardView };

function describe(step: string, { tx: hash, ts }: ReturnType<typeof timed>, run: BlendRun, halted: boolean): Told {
  const { reactions, positions, observations: { oraclesDuringAttack: seen }, guard } = run;
  const price = (quote: Quote) => quote ? usd(quote.price) : "none";
  const collateral = (side: Side) => ({ "Collateral (tUSTRY)": token(positions.before[side].attacker.collateral[0]) });
  switch (step.replace(/^(setup|cleanup) /, "")) {
    case "sdexFeed set_sep": return { title: "Mock SDEX price feed updated", lane: "guard" };
    case "secondaryFeed set_sep": return { title: "Second mock price feed updated", lane: "guard" };
    case "sdexFeed CETES":
      return { title: "Naive feed gets the guard's CETES price", lane: "naive", facts: { Price: price(seen.naive.CETES) } };
    case "post_snapshot": return { title: "Attester posts the 24-hour market report", lane: "guard" };
    case "NAV navPublisher": return { title: "First publisher votes on the net asset value", lane: "guard" };
    case "NAV navPublisher2": return { title: "Second publisher votes on the net asset value", lane: "guard" };
    case "refresh CETES": return { title: "Guard stores a CETES round", lane: "guard" };
    case "refresh":
      return {
        title: "Guard evaluates the asset and stores a round", lane: "guard",
        guard: view(step.startsWith("setup") ? guard.before! : guard.restored!),
      };
    case "attacker supplies tUSTRY guard":
      return { title: "Attacker puts collateral in the guarded pool", lane: "attacker", facts: collateral("guard") };
    case "attacker supplies tUSTRY naive":
      return { title: "Attacker puts collateral in the naive pool", lane: "attacker", facts: collateral("naive") };
    case "thin-pump":
      return {
        title: "Attacker buys at a premium on the thin market", lane: "attacker",
        facts: { "Trade price (tUSDC)": price(seen.naive.tUSTRY) },
      };
    case "attacker borrows CETES naive":
      return {
        title: "Naive pool pays out the loan", lane: "naive", facts: {
          "Oracle price": price(seen.naive.tUSTRY), "Loan (CETES)": token(reactions["naive.borrow"].amount),
          "Left in pool (CETES)": token(positions.after.naive.held.CETES),
        },
      };
    case "attacker borrow refused guard": {
      const { trace } = reactions["guard.borrow"].transaction;
      const answer = trace.find(t => t.call === "lastprice" && "returned" in t);
      const error = trace.find(t => t.error)?.error;
      if (reactions["guard.borrow"].transaction.hash !== hash || !answer || answer.returned !== null ||
          error !== reactions["guard.borrow"].error) throw new Error("The refusal has no confirmed cause");
      return {
        title: "Guarded pool refuses the same loan", lane: "guard", facts: {
          Transaction: "failed", "Oracle price": "none", Error: error,
          "Requested (CETES)": token(reactions["naive.borrow"].amount),
          "Left in pool (CETES)": token(positions.after.guard.held.CETES),
        },
      };
    }
    case "honest borrow guard":
      return {
        title: "Guarded pool makes an honest loan", lane: "guard",
        facts: { "Loan (CETES)": token(reactions["guard.honestBorrow"].amount) },
      };
    case "attacker withdraws tUSTRY guard":
      return { title: "Attacker takes back the collateral from the guarded pool", lane: "attacker", facts: collateral("guard") };
  }
  const event = run.watcher.find(e => e.tx === hash && step === "agent " + e.action);
  if (!event) throw new Error("Unknown run step: " + step);
  const code = event.asset && assetCode(event.asset[1]);
  const asset: Record<string, string> = code ? { Asset: code } : {};
  const id: Record<string, string> = {
    Challenge: `#${event.id}`, ...(event.bond && { "Bond (tUSDC)": token(event.bond) }),
  };
  switch (event.action) {
    case "set_sdex":
      return {
        title: "Agent copies the SDEX price to the naive feed", lane: "watcher",
        facts: { ...asset, ...(!halted && { Price: price(seen.naive.tUSTRY) }) },
      };
    case "set_mock_secondary": return { title: "Agent updates the second mock feed", lane: "watcher", facts: asset };
    case "post_snapshot": {
      // Posting a report makes the guard evaluate the asset, so it can change state here.
      const changed = change(hash);
      if (!changed) return { title: "Agent posts the measured 24-hour market report", lane: "watcher", facts: asset };
      const halts = changed.state === "Halt";
      return {
        title: `Agent's market report ${halts ? "makes the guard halt" : `returns the guard to ${changed.state}`}`,
        lane: "guard", facts: { ...asset, ...(halts && { "Oracle price": price(seen.guard.tUSTRY) }) }, guard: changed,
      };
    }
    case "refresh": {
      const told: Told = { title: "Agent has the guard store a round", lane: "watcher", facts: asset };
      const after = view(guard.after!);
      if (code !== "tUSTRY" || ts < after.roundTs || ts >= after.roundTs + bucketSecs) return told;
      // The runner read this round after the reveal. On a halted asset the reveal only adds CHALLENGED.
      return { ...told, guard: { ...after, reasons: after.reasons.filter(r => r !== "CHALLENGED") } };
    }
    case "commit": return { title: "Watcher commits a bonded challenge", lane: "watcher", facts: id };
    case "reveal":
      return { title: "Watcher reveals its claim", lane: "watcher", facts: { ...id, Claim: event.kind! }, guard: view(guard.after!) };
    case "finalize": {
      const { outcome, reward } = run.challenges.find(c => c.id === event.id)!;
      return {
        title: "Challenge is finalized", lane: "watcher",
        facts: { ...id, Result: outcome!, "Reward (tUSDC)": token(reward!) },
      };
    }
    case "withdraw":
      return { title: "Watcher withdraws bond and reward", lane: "watcher", facts: { "Paid (tUSDC)": token(event.amount!) } };
  }
  throw new Error("Unknown run step: " + step);
}

export function blendReplay(path: string, record: Run): BlendReplay {
  const run = record as unknown as BlendRun;
  if (run.status !== "complete") throw new Error("The run is " + run.status);
  const startedAt = Math.floor(Date.parse(run.startedAt) / 1000);
  if (Number.isNaN(startedAt)) throw new Error("Invalid time: " + run.startedAt);

  const steps = [funding(run, "guard", startedAt), funding(run, "naive", startedAt)];
  let phase: Step["phase"] = "setup";
  let halted = false;
  for (const { step, hash } of run.transactions) {
    const time = timed(hash);
    // The agent's fresh journal also listed outcomes of challenges from earlier runs.
    if (time.ts < startedAt) continue;
    if (step === "thin-pump") steps.push(comparison(run));
    if (step.startsWith("attacker supplies")) phase = "run";
    const { title, lane, facts = {}, guard = null } = describe(step, time, run, halted);
    halted ||= guard?.state === "Halt";
    steps.push({
      ...time, title, lane, facts, guard,
      phase: step.startsWith("cleanup ") || step.startsWith("attacker withdraws") ? "cleanup" : phase,
    });
  }

  const { attacker, naive, guard } = run.result;
  const during = view(run.guard.after!);
  const amounts: BlendOutcome["blend"] = {
    attacker: {
      gained: { amount: plain(attacker.CETES), token: "CETES" },
      spent: [{ amount: plain(attacker.tUSTRY), token: "tUSTRY" }, { amount: plain(attacker.tUSDC), token: "tUSDC" }],
      net: { amount: exact(attacker.netUsd), token: "USD" },
    },
    lenderLoss: loss(naive), guardedLoss: loss(guard),
  };
  const bond = (value?: string) => value === undefined ? null : token(value);
  return {
    scenario: "blend-pool", path, startedAt, asset: assetCode(run.asset), steps,
    outcome: {
      summary: `The naive Blend pool lent ${amounts.attacker.gained.amount} CETES against a price of ` +
        `${usd(run.observations.oraclesDuringAttack.naive.tUSTRY!.price)} and was left with a shortfall of ` +
        `${amounts.lenderLoss.amount} CETES. The guard was in ${during.state} (${during.reasons.join(", ")}) and gave no price, ` +
        `so the guarded pool refused the same loan and lost ${amounts.guardedLoss.amount} CETES.`,
      guard: { before: view(run.guard.before!), live: null, during, restored: view(run.guard.restored!) },
      naive: null, guarded: null, claim: null,
      challenges: run.challenges.filter(c => c.transactions.commit).map(({ id, kind, outcome, bond: posted, reward }) =>
        ({ id, kind: kind ?? null, status: outcome ?? null, bond: bond(posted), reward: bond(reward) })),
      blend: amounts,
    },
  };
}
