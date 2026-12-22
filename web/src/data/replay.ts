import { assetCode } from "./deployment";
import { token, usd } from "./format";
import type { GuardState, Reaction } from "./live";
import { runs, type ChallengeSummary, type GuardReport, type RawReaction, type Run, type WatcherEvent } from "./runs";
import times from "./tx-times.json";

export type Lane = "attacker" | "naive" | "guard" | "watcher";
export type GuardView = {
  state: GuardState; reasons: string[]; price: string; nav: string | null; median: string | null; roundTs: number;
};
export type Step = {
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
  // `during` is the state the consumers met.
  guard: { before: GuardView; during: GuardView; restored: GuardView | null };
  naive: Answers | null; guarded: Answers | null;
  claim: { side: string; amount: string } | null;
  challenges: { id: string; kind: string | null; status: string | null; bond: string | null; reward: string | null }[];
};
export type Replay = {
  scenario: string; path: string; startedAt: number; asset: string; steps: Step[]; outcome: Outcome;
};

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function view(r: GuardReport): GuardView {
  return {
    state: r.state as GuardState, reasons: r.reasonNames, price: usd(r.price),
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

type Scene = { run: Run; event?: WatcherEvent; challenge?: ChallengeSummary };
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

function consumerStep(run: Run, action: string, side: "guard" | "naive", detail?: string): Told | undefined {
  const reply = answers(run, side)!;
  const told = (title: string, a?: Answer): Told => ({ title, lane: side, facts: a && answerFacts(a) });
  const name = names[side];
  switch (action) {
    case "optionLite.create_series": return told(`${name} call series created`);
    case "optionLite.buy": return told(`Calls bought on the ${side === "guard" ? "guarded" : "naive"} series`);
    case "optionLite.settle":
      return told(side === "guard" ? "Guarded call series defers" : "Naive call series settles", reply.option);
    case "optionLite.exercise": return told(`${name} calls exercised`, reply.exercise);
    case "perpLite.open": return told(`Short position opened on the ${side === "guard" ? "guarded" : "naive"} perp`);
    case "perpLite.liquidate":
      return told(side === "guard" ? "Guarded perp refuses to liquidate" : "Naive perp liquidates the position", reply.perp);
    case "predictionMarket.bet": return told(`Bet on ${detail} in the ${side === "guard" ? "guarded" : "naive"} market`);
    case "predictionMarket.settle":
      return told(side === "guard" ? "Guarded market defers" : "Naive market settles", reply.prediction);
    case "predictionMarket.claim": {
      const claim = run.observations["prediction.naive.claim"]!;
      return told(`${name} market pays the ${claim.side} side`, { status: `Won ${claim.side}`, amount: token(claim.amount) });
    }
  }
}

function agentStep(action: string, { run, event, challenge }: Scene): Told | undefined {
  if (!event) return;
  const asset = event.asset ? { Asset: assetCode(event.asset[1]) } : undefined;
  const id = { Challenge: `#${event.id}`, ...(event.bond && { "Bond (tUSDC)": token(event.bond) }) };
  switch (action) {
    case "set_sdex": return { title: "Agent copies the SDEX price to the mock feed", lane: "watcher", facts: asset };
    case "set_mock_secondary": return { title: "Agent updates the second mock feed", lane: "watcher", facts: asset };
    case "post_snapshot":
      return {
        title: "Agent posts the measured 24-hour market report", lane: "watcher",
        facts: { ...asset, "Depth (USD)": usd(event.depth!), "Mid price": usd(event.mid!) },
      };
    case "refresh": return { title: "Agent has the guard store a round", lane: "watcher", facts: asset };
    case "settle": {
      if (event.id === run.markets!.naive) return consumerStep(run, "predictionMarket.settle", "naive");
      // The reasons were recorded only for the run's own settle call.
      return { title: "Guarded market defers", lane: "guard", facts: { Result: "Deferred" } };
    }
    case "commit": return { title: "Watcher commits a bonded challenge", lane: "watcher", facts: id };
    case "reveal":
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

function attackStep(step: string, { observations: o, reactions }: Run): Told | undefined {
  const disagree = o["nav.disagree"];
  const band = o["nav.within_band"];
  switch (step) {
    case "thin-pump":
      return {
        title: "Attacker buys at a premium on the thin market", lane: "attacker",
        facts: { "Naive feed price": usd(reactions["prediction.naive.settle"].price!) },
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
    case "agent reveal": return guard.challenged ?? (scenario === "thin-pump" ? guard.after : undefined);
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
      run, event: run.watcher.find(e => e.tx === hash),
      challenge: run.challenges.find(c => c.transactions.finalize === hash),
    });
    const report = reportAfter(step, run);
    return {
      ...time, tx: hash, title, lane, facts, guard: report ? view(report) : null,
      phase: step.startsWith("cleanup ") ? "cleanup" : i < first ? "setup" : "run",
    };
  });
}

// weekend-fx sent nothing: it read the live guard and simulated a rate move offline.
function readOnlySteps({ observations: { cetes }, guard }: Run): Step[] {
  if (!cetes) return [];
  const { now: ts, sessionOpen, simulated } = cetes;
  const step = { ts, ledger: null, tx: null, lane: "guard", phase: "run" } as const;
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

function summarize(asset: string, during: GuardView, naive: Answers | null, guarded: Answers | null, claim: Outcome["claim"]) {
  const because = during.reasons.length ? ` (${during.reasons.join(", ")})` : "";
  if (!naive || !guarded) return `Read only: the guard reported ${asset} as ${during.state}${because}. No consumers took part.`;
  const { side, price } = naive.prediction;
  return `The naive market settled ${side!.toUpperCase()} at ${price}${claim ? ` and paid ${claim.amount} tUSDC` : ""}. ` +
    `The guard was in ${during.state}${because} and the guarded market answered ${guarded.prediction.status}.`;
}

export function replay(path: string, run: Run): Replay {
  const { before, after, expiry, restored } = run.guard;
  const asset = assetCode(run.asset);
  const during = view((expiry ?? after)!);
  const [naive, guarded] = [answers(run, "naive"), answers(run, "guard")];
  const won = run.observations["prediction.naive.claim"];
  const claim = won ? { side: won.side, amount: token(won.amount) } : null;
  const amount = (value?: string) => value === undefined ? null : token(value);
  return {
    scenario: run.scenario, path, startedAt: seconds(run.startedAt), asset,
    steps: run.transactions.length ? transactionSteps(run) : readOnlySteps(run),
    outcome: {
      summary: summarize(asset, during, naive, guarded, claim),
      guard: { before: view(before!), during, restored: restored ? view(restored) : null },
      naive, guarded, claim,
      challenges: run.challenges.map(({ id, kind, outcome, bond, reward }) =>
        ({ id, kind: kind ?? null, status: outcome ?? null, bond: amount(bond), reward: amount(reward) })),
    },
  };
}

export const replays = runs.map(({ path, run }) => replay(path, run));

export type Activity = {
  run: string; runStartedAt: number; ts: number; role: string; action: string; result: string;
  asset: string | null; kind: string | null; challenge: string | null; tx: string | null;
};
// What the watcher agent logged during the runs. These are records, not a live feed.
export const activity: Activity[] = runs.flatMap(({ run }) => run.watcher.map(e => ({
  run: run.scenario, runStartedAt: seconds(run.startedAt), ts: seconds(e.ts), role: e.role, action: e.action,
  result: e.result, asset: e.asset && assetCode(e.asset[1]), kind: e.kind,
  challenge: ["commit", "reveal", "finalize", "outcome"].includes(e.action) ? e.id ?? null : null, tx: e.tx,
})));
