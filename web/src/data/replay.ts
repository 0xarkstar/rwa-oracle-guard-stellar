import { blendReplay } from "./blendReplay";
import { chainEvents } from "./chainEvents";
import { assetCode } from "./deployment";
import { token, usd } from "./format";
import { navReplay } from "./navReplay";
import type { GuardState, Reaction } from "./live";
import { runs, type ChallengeSummary, type GuardReport, type RawReaction, type Run, type WatcherEvent } from "./runs";
import times from "./tx-times.json";

export type Lane = "attacker" | "naive" | "guard" | "watcher";
export type GuardView = {
  state: GuardState; reasons: string[]; price: string | null; nav: string | null; median: string | null; roundTs: number;
};
export type Step = {
  // The step's name in the run record. A name can occur more than once.
  name: string | null;
  // Ledger close time. A read-only step has no transaction and carries the time of the read.
  ts: number; ledger: number | null; tx: string | null;
  title: string; lane: Lane; phase: "setup" | "run" | "cleanup";
  facts: Record<string, string>;
  // The guard's report right after this step, where the run recorded one.
  guard: GuardView | null;
};
export type Answer = Reaction & { amount?: string };
export type Answers = { perp: Answer; prediction: Answer; option: Answer; exercise: Answer };
export type Outcome = {
  summary: string;
  // `during` is the state the consumers met. `live` is the evaluation a live challenge was based on.
  guard: { before: GuardView; live: GuardView | null; during: GuardView; restored: GuardView | null };
  naive: Answers | null; guarded: Answers | null;
  claim: { side: string; amount: string } | null;
  challenges: { id: string; kind: string | null; status: string | null; bond: string | null; reward: string | null }[];
};
export type Replay = {
  scenario: string; path: string; startedAt: number; asset: string; steps: Step[]; outcome: Outcome;
  record: Run;
};

function seconds(iso: string) {
  const ts = Math.floor(Date.parse(iso) / 1000);
  if (Number.isNaN(ts)) throw new Error("Invalid time: " + iso);
  return ts;
}

function view(r: GuardReport): GuardView {
  return {
    state: r.state as GuardState, reasons: r.reasonNames, price: r.price === "0" ? null : usd(r.price),
    nav: r.nav_usd === null ? null : usd(r.nav_usd), median: r.median === null ? null : usd(r.median),
    roundTs: Number(r.timestamp),
  };
}

function answer({ status, side, price, reason, reasons, amount }: RawReaction): Answer {
  return {
    status, ...(side && { side }), ...(price && { price: usd(price) }), ...(reason && { reason }),
    ...(reasons && { reasons }), ...(amount && { amount: token(amount) }),
  };
}

function answers(run: Run, side: "guard" | "naive"): Answers | null {
  if (!run.markets) return null;
  const get = (name: string) => answer(run.reactions[name]);
  return {
    perp: get(`perp.${side}.liquidate`), prediction: get(`prediction.${side}.settle`),
    option: get(`option.${side}.settle`), exercise: get(`option.${side}.exercise`),
  };
}

function answerFacts({ status, side, price, reasons, amount }: Answer): Record<string, string> {
  return {
    Result: side ? `${status} ${side}` : status, ...(price && { Price: price }),
    ...(reasons && { Reasons: reasons.join(", ") }), ...(amount && { "Paid (tUSDC)": amount }),
  };
}

type Scene = { run: Run; hash: string; event?: WatcherEvent; challenge?: ChallengeSummary };
type Told = { title: string; lane: Lane; facts?: Record<string, string> };

// Steps that several stages of a run share, without the stage in front.
const stage = /^(setup|expiry|cleanup|stolen-nav within-band|stolen-nav|stolen-attester|stale-nav|issuer-freeze) /;
const fixed: Record<string, Told> = {
  "sdexFeed set_sep": { title: "Mock SDEX price feed updated", lane: "guard" },
  "secondaryFeed set_sep": { title: "Second mock price feed updated", lane: "guard" },
  "post_snapshot": { title: "Attester posts the 24-hour market report", lane: "guard" },
  "NAV navPublisher": { title: "First publisher votes on the net asset value", lane: "guard" },
  "NAV navPublisher2": { title: "Second publisher votes on the net asset value", lane: "guard" },
  "refresh": { title: "Guard evaluates the asset and stores a round", lane: "guard" },
  "close perp guard": { title: "Guarded perp position closed", lane: "guard" },
  "close perp naive": { title: "Naive perp position closed", lane: "naive" },
  "unfreeze": { title: "Issuer authorizes the holder again", lane: "guard" },
  "restore config set_asset": { title: "Admin queues the original guard limits", lane: "guard" },
  "restore config execute": { title: "Original guard limits take effect", lane: "guard" },
  "create guard": { title: "Guarded prediction market created", lane: "guard" },
  "create naive": { title: "Naive prediction market created", lane: "naive" },
};

const names = { guard: "Guarded", naive: "Naive" };
// What a guarded settlement did, in the words of its own result.
const settlement = (what: string, status?: string) =>
  status === "Deferred" ? `Guarded ${what} defers` : status === "Settled" ? `Guarded ${what} settles` : `Guarded ${what} is asked to settle`;

function consumerStep(run: Run, action: string, side: "guard" | "naive", detail?: string): Told | undefined {
  const reply = answers(run, side)!;
  const told = (title: string, a?: Answer): Told => ({ title, lane: side, facts: a && answerFacts(a) });
  const name = names[side];
  switch (action) {
    case "optionLite.create_series": return told(`${name} call series created`);
    case "optionLite.buy": return told(`Calls bought on the ${side === "guard" ? "guarded" : "naive"} series`);
    case "optionLite.settle":
      return told(side === "guard" ? settlement("call series", reply.option.status) : "Naive call series settles", reply.option);
    case "optionLite.exercise": return told(`${name} calls exercised`, reply.exercise);
    case "perpLite.open": return told(`Short position opened on the ${side === "guard" ? "guarded" : "naive"} perp`);
    case "perpLite.liquidate":
      return told(side === "guard" ? "Guarded perp refuses to liquidate" : "Naive perp liquidates the position", reply.perp);
    case "predictionMarket.bet": return told(`Bet on ${detail} in the ${side === "guard" ? "guarded" : "naive"} market`);
    case "predictionMarket.settle":
      return told(side === "guard" ? settlement("market", reply.prediction.status) : "Naive market settles", reply.prediction);
    case "predictionMarket.claim": {
      const claim = run.observations["prediction.naive.claim"]!;
      return told(`${name} market pays the ${claim.side} side`, { status: `Won ${claim.side}`, amount: token(claim.amount) });
    }
  }
}

function agentStep(action: string, { run, hash, event, challenge }: Scene): Told | undefined {
  if (!event) return;
  const asset = event.asset ? { Asset: assetCode(event.asset[1]) } : undefined;
  const id = { Challenge: `#${event.id}`, ...(event.bond && { "Bond (tUSDC)": token(event.bond) }) };
  switch (action) {
    case "set_sdex": {
      // Only the copy made right after the trade carried the traded price.
      const pumped = run.scenario === "thin-pump" && run.transactions.find(t => t.step === "agent set_sdex")!.hash === hash;
      return {
        title: "Agent copies the SDEX price to the mock feed", lane: "watcher",
        facts: { ...asset, ...(pumped && { "Naive feed price": usd(run.reactions["prediction.naive.settle"].price!) }) },
      };
    }
    case "set_mock_secondary": return { title: "Agent updates the second mock feed", lane: "watcher", facts: asset };
    case "post_snapshot":
      return {
        title: "Agent posts the measured 24-hour market report", lane: "watcher",
        facts: { ...asset, "Depth (USD)": usd(event.depth!), "Mid price": usd(event.mid!) },
      };
    case "refresh": return { title: "Agent has the guard store a round", lane: "watcher", facts: asset };
    case "settle": {
      if (event.id === run.markets!.naive) return consumerStep(run, "predictionMarket.settle", "naive");
      // The record keeps no result of the agent's own settle call. The contract event does.
      const result = chainEvents.find(e => e.tx === hash && (e.event === "deferred" || e.event === "settled"));
      if (result?.event !== "deferred") return { title: settlement("market"), lane: "guard" };
      return {
        title: settlement("market", "Deferred"), lane: "guard",
        facts: { Result: "Deferred", Reasons: result.reasons?.join(", ") ?? result.reason },
      };
    }
    case "commit": return { title: "Watcher commits a bonded challenge", lane: "watcher", facts: id };
    case "reveal":
      // The contract judges a live mismatch itself, inside the reveal.
      if (challenge) return {
        title: "Contract checks the claim and upholds the challenge", lane: "watcher",
        facts: { ...id, Claim: event.kind!, Result: challenge.outcome!, "Reward (tUSDC)": token(challenge.reward!) },
      };
      return {
        title: "Watcher reveals its claim", lane: "watcher",
        facts: { ...id, Claim: event.kind!, "Evidence hash": event.evidence_hash! },
      };
    case "finalize":
      return {
        title: "Challenge is finalized", lane: "watcher",
        facts: { ...id, Result: challenge!.outcome!, "Reward (tUSDC)": token(challenge!.reward!) },
      };
    case "withdraw":
      return { title: "Watcher withdraws bond and reward", lane: "watcher", facts: { "Paid (tUSDC)": token(event.amount!) } };
  }
}

function attackStep(step: string, { observations: o, guard }: Run): Told | undefined {
  const disagree = o["nav.disagree"];
  const band = o["nav.within_band"];
  switch (step) {
    case "thin-pump":
      return {
        title: "Attacker buys at a premium on the thin market", lane: "attacker",
        // The trade itself moves no feed. The reporter's next step does.
        facts: { "Naive feed price": usd(guard.before!.median!) },
      };
    case "stolen-nav fake +5% vote":
      return { title: "Stolen publisher key votes a false value", lane: "attacker", facts: { Vote: usd(disagree!.fake) } };
    case "stolen-nav honest vote":
      return { title: "Honest publisher votes and the quorum disagrees", lane: "guard", facts: { Vote: usd(disagree!.honest) } };
    case "stolen-nav restore navPublisher": return { ...fixed["NAV navPublisher"] };
    case "stolen-nav restore navPublisher2": return { ...fixed["NAV navPublisher2"] };
    case "stolen-nav within-band +5bp fake":
      return { title: "Stolen key votes just inside the allowed band", lane: "attacker", facts: { Vote: usd(band!.fake) } };
    case "stolen-nav within-band honest":
      return {
        title: "Honest vote limits the shift", lane: "guard",
        facts: { Vote: usd(band!.honest), "Accepted value": usd(band!.after), "Shift (bp)": String(band!.shiftBps) },
      };
    case "stolen-attester fake deep snapshot": {
      const { fake, horizon } = o.attester!;
      return {
        title: "Stolen attester key reports a deep market", lane: "attacker", facts: {
          "Claimed volume (USD)": usd(fake.volume_24h_usd), "Real volume (USD)": usd(horizon.volume_24h_usd),
          "Claimed trades": String(fake.trades_24h), "Real trades": String(horizon.trades_24h),
        },
      };
    }
    case "issuer-freeze set_authorized false":
      return { title: "Issuer revokes a watched holder's authorization", lane: "attacker" };
    case "stale-nav max_age set_asset":
      return { title: "Demo queues a short maximum age for the net asset value", lane: "attacker" };
    case "stale-nav max_age execute":
      return { title: "Short maximum age takes effect and no new value arrives", lane: "attacker" };
  }
}

function describe(step: string, scene: Scene): Told {
  const consumer = /^(\w+\.\w+) (guard|naive)(?: (Yes|No))?$/.exec(step);
  const told = step.startsWith("agent ") ? agentStep(step.slice(6), scene)
    : consumer ? consumerStep(scene.run, consumer[1], consumer[2] as "guard" | "naive", consumer[3])
    : attackStep(step, scene.run) ?? fixed[step.replace(stage, "")];
  if (!told) throw new Error("Unknown run step: " + step);
  return told;
}

// The report each step left behind. In thin-pump the runner read "after" when the
// agent pass was over, and the reveal was the last step that changed the guard.
function reportAfter(step: string, { scenario, guard }: Run) {
  switch (step) {
    case "setup refresh": return guard.before;
    case "agent reveal": return guard.challenged ?? (["thin-pump", "live-mismatch"].includes(scenario) ? guard.after : undefined);
    case "stale-nav refresh": case "issuer-freeze refresh":
    case "stolen-nav refresh": case "stolen-attester refresh": return guard.after;
    case "expiry refresh": return guard.expiry;
    case "stolen-nav within-band refresh": return guard.band;
    case "cleanup refresh": return guard.restored;
  }
}

function transactionSteps(run: Run): Step[] {
  const first = run.transactions.findIndex(({ step }) => attackStep(step, run));
  return run.transactions.map(({ step, hash }, i) => {
    const time = (times as Record<string, { ledger: number; ts: number }>)[hash];
    if (!time) throw new Error(`No ledger time for ${hash}. Run npm --prefix web run tx-times`);
    const { title, lane, facts = {} } = describe(step, {
      run, hash, event: run.watcher.find(e => e.tx === hash),
      challenge: run.challenges.find(c => [c.transactions.finalize, c.transactions.outcome].includes(hash)),
    });
    const report = reportAfter(step, run);
    const change = chainEvents.find(e => e.tx === hash && e.event === "state_changed");
    const guard = report ? view(report)
      : change?.event === "state_changed" ? {
        state: change.state, reasons: change.reasons, price: null, nav: null, median: null, roundTs: change.roundTs,
      } : null;
    return {
      ...time, name: step, tx: hash, title, lane, facts, guard,
      phase: step.startsWith("cleanup ") ? "cleanup" : i < first ? "setup" : "run",
    };
  });
}

// weekend-fx sent nothing: it read the live guard and simulated a rate move offline.
function readOnlySteps({ observations: { cetes }, guard }: Run): Step[] {
  if (!cetes) throw new Error("The run has no steps");
  const { now: ts, sessionOpen, simulated } = cetes;
  const step = { ts, name: null, ledger: null, tx: null, lane: "guard", phase: "run" } as const;
  return [{
    ...step, title: "Guard evaluated live, read only",
    facts: { Market: sessionOpen ? "Open" : "Closed" }, guard: view(guard.after!),
  }, {
    ...step, title: "Exchange rate move simulated offline, not on chain", guard: null,
    facts: {
      "Last price": usd(simulated.anchor), "Simulated price": usd(simulated.median),
      "Limit (bp)": String(simulated.limitBps), Reasons: simulated.reasons.join(", "),
    },
  }];
}

const because = ({ reasons }: GuardView) => reasons.length ? ` (${reasons.join(", ")})` : "";

function summarizeLive(before: GuardView, live: GuardView, [challenge]: ChallengeSummary[]) {
  if (challenge?.outcome !== "Accepted" || challenge.transactions.outcome !== challenge.transactions.reveal) {
    throw new Error("The contract did not accept the challenge in the reveal");
  }
  return `The stored round said ${before.state}${because(before)} while a live evaluation said ${live.state}${because(live)}. ` +
    `The challenge contract accepted the claim in the reveal transaction and credited a ${token(challenge.reward!)} tUSDC reward.`;
}

function summarize(asset: string, during: GuardView, naive: Answers | null, guarded: Answers | null, claim: Outcome["claim"]) {
  if (!naive || !guarded) return `Read only: the guard reported ${asset} as ${during.state}${because(during)}. No consumers took part.`;
  const { side, price } = naive.prediction;
  return `The naive market settled ${side!.toUpperCase()} at ${price}${claim ? ` and paid ${claim.amount} tUSDC` : ""}. ` +
    `The guard was in ${during.state}${because(during)} and the guarded market answered ${guarded.prediction.status}.`;
}

const scenarios = ["thin-pump", "stolen-nav-key", "stolen-attester-key", "issuer-freeze", "stale-nav", "weekend-fx", "live-mismatch"];

function replay(path: string, run: Run): Replay {
  for (const [name, report] of Object.entries(run.guard)) {
    if (!Array.isArray(report.reasonNames)) throw new Error(`The guard report ${name} has no reasonNames`);
  }
  if (run.scenario === "blend-pool") return blendReplay(path, run);
  if (run.scenario === "blend-nav") return navReplay(path, run);
  if (!scenarios.includes(run.scenario)) throw new Error("Unknown scenario: " + run.scenario);
  if (run.status !== "complete") throw new Error("The run is " + run.status);
  const { after, expiry, restored } = run.guard;
  const before = view(run.guard.before!);
  const live = run.scenario === "live-mismatch" ? view(run.guard.live!) : null;
  const asset = assetCode(run.asset);
  const during = view((expiry ?? after)!);
  const [naive, guarded] = [answers(run, "naive"), answers(run, "guard")];
  const won = run.observations["prediction.naive.claim"];
  const claim = won ? { side: won.side, amount: token(won.amount) } : null;
  const amount = (value?: string) => value === undefined ? null : token(value);
  return {
    scenario: run.scenario, path, startedAt: seconds(run.startedAt), asset, record: run,
    steps: run.transactions.length ? transactionSteps(run) : readOnlySteps(run),
    outcome: {
      summary: live ? summarizeLive(before, live, run.challenges) : summarize(asset, during, naive, guarded, claim),
      guard: { before, live, during, restored: restored ? view(restored) : null },
      naive, guarded, claim,
      challenges: run.challenges.map(({ id, kind, outcome, bond, reward }) =>
        ({ id, kind: kind ?? null, status: outcome ?? null, bond: amount(bond), reward: amount(reward) })),
    },
  };
}

// Each record stands alone, so one that cannot be used never hides the others.
export const unusable: { path: string; reason: string }[] = [];
export const replays = runs.flatMap(({ path, run }) => {
  // The desk's record is shown in its own table, see data/desk.ts.
  if (run?.scenario === "desk") return [];
  try {
    return [replay(path, run)];
  } catch (error) {
    unusable.push({ path, reason: error instanceof Error ? error.message : String(error) });
    return [];
  }
}).sort((a, b) => a.startedAt - b.startedAt);
