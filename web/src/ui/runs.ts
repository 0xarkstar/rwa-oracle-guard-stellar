import { isBlendReplay } from "../data/blendReplay";
import { chainEvents } from "../data/chainEvents";
import { token, usd } from "../data/format";
import type { GuardState } from "../data/live";
import { replays, unusable, type Replay } from "../data/replay";
import type { GuardReport, WatcherEvent } from "../data/runs";
import { isNavReplay } from "../data/navReplay";
import { blendHero } from "./blend";
import { badge, day, dayHm, dayYear, esc, hm, hms, money, proof, raw, txLink } from "./html";
import { navHero } from "./nav";
import { pumpHero } from "./pump";
import { say } from "./reasons";

type Key = [step: string, title: string];
// `id` is the name in ?run=. It is also the scenario, except where two kinds of record share one.
export type RunCopy = {
  id: string; scenario?: string; makerAssisted?: boolean; name: string; title: string; sub: string; said?: string; keys: Key[];
};

const settledLater = chainEvents.find(e => e.event === "settled" && e.market === "11")!;
const reactions: Key[] = [
  ["perpLite.liquidate guard", "Guarded perp refuses to liquidate"],
  ["predictionMarket.settle naive", "Unguarded market settles NO"],
  ["predictionMarket.settle guard", "Guarded market defers"],
];

const collateral: Key[] = [
  ["attacker supplies tUSTRY guard", "Same collateral in the guarded pool"],
  ["attacker supplies tUSTRY naive", "Same collateral in the unguarded pool"],
];
const loans: Key[] = [
  ["agent set_sdex", "The market feed copies it"], ["agent post_snapshot", "Guard halts and gives no price"],
  ["agent commit", "Watcher files a challenge with a bond"], ["attacker borrows CETES naive", "Unguarded pool pays out the loan"],
  ["attacker borrow refused guard", "Guarded pool refuses the same loan"], ["agent finalize", "Watcher's challenge upheld"],
  ["honest borrow guard", "Guarded pool makes an honest loan"],
];

export const runCopy: RunCopy[] = [
  // Its title and text are the page's first screen, see ui/pools.ts.
  { id: "blend-nav", name: "Three pools", title: "", sub: "", keys: [] },
  {
    id: "blend-pool", makerAssisted: false, name: "Two pools", title: "One pool paid out 95 of 100 CETES on a false price. The guarded pool, none.",
    sub: "Both pools run on our own instance of Blend's published, unmodified code, collateral factor 0.90. Only the oracle differs. Our accounts play attacker, lender and market maker.",
    keys: [],
  },
  {
    id: "thin-pump", name: "Thin-market pump", title: "Two accounts moved the price 20% with a 0.12 tUSDC trade.",
    sub: "Twin markets ask if tUSTRY is above 1.01 USD in the 23:00 UTC round. One reads the market feed. The other reads the guard, which checks it against NAV, the issuer's value per token.",
    keys: [],
  },
  {
    id: "blend-pool-maker-assisted", scenario: "blend-pool", makerAssisted: true, name: "Maker-assisted",
    title: "The earlier Blend run: our market maker helped.",
    sub: "Here our market maker raised its own offers for the attacker's trade. One Blend pool reads the market feed, its twin reads the guard.",
    keys: [...collateral, ["thin-pump", "Our two accounts trade at the false price"], ...loans],
  },
  {
    id: "stale-nav", name: "Stale NAV", title: "The fund's NAV went out of date, so settlement waited.",
    sub: "We cut the allowed age of the NAV, the issuer's value per token, to 2 minutes and let the last one pass it.",
    said: `<b>The price was still right in this run</b>, so the readers without the guard lost nothing. The guarded market settled NO at 1.00 at ${hms(settledLater.ts)} UTC, after the guard was back to normal. ${txLink(settledLater.tx, "Guarded market settles NO")}`,
    keys: [["setup refresh", "Guard checks tUSTRY"], ["stale-nav max_age execute", "NAV age limit cut to 2 minutes"],
      ["stale-nav refresh", "NAV is too old: caution"], ...reactions, ["cleanup NAV navPublisher", "NAV republished: normal again"]],
  },
  {
    id: "stolen-nav-key", name: "Stolen NAV key", title: "One stolen NAV key could not move the price.",
    sub: "Two publishers must agree on the NAV, the issuer's value per token. One of them, stolen, voted 1.05. The honest one voted 1.00.",
    said: "<b>What a stolen key can still do:</b> a fake vote close enough to the honest one is averaged in. A second try at 1.0005 moved the NAV by 0.025%, and the served price stayed 1.00.",
    keys: [["setup refresh", "Guard checks tUSTRY"], ["stolen-nav fake +5% vote", "Stolen key votes a NAV of 1.05"],
      ["stolen-nav honest vote", "Honest key votes 1.00: caution"], ...reactions,
      ["stolen-nav restore navPublisher2", "Both keys agree: normal again"], ["stolen-nav within-band +5bp fake", "Stolen key votes 1.0005"],
      ["stolen-nav within-band refresh", "NAV moves 0.025%, state stays normal"]],
  },
  {
    id: "stolen-attester-key", name: "Stolen attester key", title: "A stolen key faked a deep market. The watcher caught it.",
    sub: "An attester is the account that reports how much tUSTRY trades. With its key stolen, the guard believed a fake report at first.",
    keys: [["setup refresh", "Guard checks tUSTRY"], ["stolen-attester fake deep snapshot", "Stolen key reports a deep market"],
      ["stolen-attester refresh", "Guard accepts the report: still normal"], ["agent commit", "Watcher's challenge: 20 tUSDC bond"],
      ["agent reveal", "Claim revealed: false report. Caution"], ...reactions, ["agent finalize", "Challenge upheld: 5 tUSDC reward"]],
  },
  {
    id: "issuer-freeze", name: "Issuer freeze", title: "The issuer froze an account, and the guard halted.",
    sub: "A frozen token may not be redeemable, whatever its market price says.",
    said: "<b>The price was still right in this run</b>, so the readers without the guard lost nothing. They also never saw the freeze.",
    keys: [["setup refresh", "Guard checks tUSTRY"], ["issuer-freeze set_authorized false", "Issuer freezes a watched account"],
      ["issuer-freeze refresh", "Guard halts and gives no price"], ...reactions,
      ["cleanup unfreeze", "Issuer lifts the freeze"], ["cleanup NAV navPublisher", "Next round: normal again"]],
  },
  {
    id: "live-mismatch", name: "Live mismatch", title: "The stored state was out of date. The contract judged it itself.",
    sub: "The last round still said normal, but our demo feeds had gone stale since. The watcher bonded 10 tUSDC on the mismatch.",
    keys: [["agent commit", "Watcher's challenge: 10 tUSDC bond"], ["agent reveal", "Claim revealed, challenge upheld at once"]],
  },
  {
    id: "weekend-fx", name: "Weekend FX", title: "Market closed, price steady: the guard stayed normal.",
    sub: "CETES is priced in Mexican pesos. We read the live guard while its home market was shut, and sent no transactions.",
    keys: [],
  },
];

export const tells = (copy: RunCopy, replay: Replay) => replay.scenario === (copy.scenario ?? copy.id) &&
  (!isBlendReplay(replay) || replay.outcome.blend.makerAssisted === copy.makerAssisted);

const fullReplay = (copy: RunCopy, replay: Replay) => copy.id === "thin-pump" ? pumpHero(replay)
  : copy.id === "blend-pool" && isBlendReplay(replay) ? blendHero(replay) : isNavReplay(replay) ? navHero(replay) : null;

// The entries of the picker, each with its newest record that can be used.
export const shownRuns = runCopy.flatMap(copy => {
  for (const replay of replays.filter(r => tells(copy, r)).reverse()) {
    try {
      return [{ copy, replay, hero: fullReplay(copy, replay) }];
    } catch (error) {
      unusable.push({ path: replay.path, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return [];
});

export const claims: Record<string, string> = {
  ThinMarket: "The price came from a thin market",
  FalseSnapshot: "The market depth report was false",
  LiveStateMismatch: "The stored state did not match the live checks",
};

const perpWords: Record<string, string> = {
  Healthy: "healthy, left open", OraclePaused: "liquidation refused", Liquidated: "liquidated",
};
const list = (rows: [string, string][]) => `<dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`;

function reasonsOf({ reasonNames }: GuardReport) {
  // The held price is a consequence. An old NAV matters only where it is the sole reason.
  const causes = reasonNames.filter(f => f !== "FALLBACK_PRICE"), others = causes.filter(f => f !== "NAV_STALE");
  return esc(say(others.length ? others : causes).join(" ")) || "All checks pass.";
}

// A short run: the guard before and after, what each reader did, and the transactions, all from its record.
export function renderRun(root: HTMLElement, copy: RunCopy, replay: Replay) {
  const { steps, record, asset, startedAt } = replay;
  const { guard, observations, reactions: replies } = record;
  // A record can also list the outcomes of challenges from earlier runs. Those have no commit.
  const challenge = record.challenges.find(c => c.transactions.commit);
  const at = (name: string) => {
    const step = steps.find(s => s.name === name);
    if (!step?.tx) throw new Error("The record has no step " + name);
    return { ts: step.ts, tx: step.tx };
  };
  const time = (name: string) => `${hms(at(name).ts)} UTC`;
  const pane = (r: GuardReport, when: string, text: string) => {
    // In HALT the guard serves no price. In CAUTION it can serve the last good one.
    const kept = r.state === "Halt" ? ", last good. Not served." : r.reasonNames.includes("FALLBACK_PRICE") ? ", last good" : "";
    const unit = `${asset} in USD${kept}`;
    const price = r.price === "0" ? "No price" : `${raw(r.price)} <small>${unit}</small>`;
    return `<div class="box"><time class="num">${when}</time>${badge(r.state as GuardState)}<p class="p num">${price}</p><p>${text}</p></div>`;
  };
  let panes: string[], said = copy.said ?? "";
  const outs: string[] = [];

  if (copy.id === "stolen-attester-key") {
    const { fake, horizon } = observations.attester!;
    const report = (s: typeof fake) => `${money(usd(s.volume_24h_usd))} traded, ${s.trades_24h.toLocaleString("en-US")} trades`;
    panes = [pane(guard.before!, time("setup refresh"), `True report: ${report(horizon)}.`),
      pane(guard.after!, time("stolen-attester refresh"), `Fake report: ${report(fake)}. The guard trusts it.`),
      pane(guard.challenged!, time("agent reveal"), reasonsOf(guard.challenged!))];
  } else if (copy.id === "weekend-fx") {
    const { now, simulated } = observations.cetes!;
    panes = [pane(guard.before!, `Round ${hm(Number(guard.before!.timestamp))} UTC`, "Last stored round."),
      pane(guard.after!, `Read ${hms(now)} UTC`, "Checked live, home market closed. All checks pass.")];
    said = `<b>What would trip it:</b> we repeated the check offline with the peso 1% weaker. The price came out at <span class="num">${raw(simulated.median)}</span>, past the ${simulated.limitBps / 100}% limit for a closed market, and the guard would have flagged it. No protocol in this demo uses CETES.`;
  } else if (isBlendReplay(replay)) {
    const { attacker, lenderLoss, guardedLoss } = replay.outcome.blend;
    const fact = (name: string, key: string) => esc(steps.find(s => s.name === name)?.facts[key]);
    const cetes = (n: string) => `${Number(n).toFixed(2).replace(/\.00$/, "")} CETES`;
    // The runner read `after` once the challenge was revealed. The first halted step has the reasons of the halt itself.
    const halt = steps.find(s => s.guard?.state === "Halt")!, halted = { ...guard.after!, reasonNames: halt.guard!.reasons };
    panes = [pane(guard.before!, time("setup refresh"), "All checks pass."), pane(halted, `${hms(halt.ts)} UTC`, reasonsOf(halted))];
    outs.push(`<article class="box out paid"><h3>Without the guard <small>reads the feed: <b class="num">${fact("attacker borrows CETES naive", "Oracle price")}</b></small></h3><p class="flow num">${Number(attacker.gained.amount)} <small>CETES lent</small></p><p class="says">The loan is worth more than its collateral.</p>${
      list([["Loan", proof("paid out", at("attacker borrows CETES naive").tx)], ["Lender's shortfall", cetes(lenderLoss.amount)]])}</article>`,
    `<article class="box out kept"><h3>With the guard <small>reads the guard: <b class="num">no price</b></small></h3><p class="flow num">refused</p><p class="says">Without a price the pool makes no loan.</p>${
      list([["Loan", proof("failed", at("attacker borrow refused guard").tx)], ["Lender's shortfall", cetes(guardedLoss.amount)]])}</article>`);
    said = `<b>How the price was made:</b> in one transaction our market maker raised its offers to <span class="num">${fact("thin-pump", "Trade price (tUSDC)")}</span> and another account of ours bought 0.1 tUSTRY. We deployed both pools, and the lender and the borrower are ours too. Once the guard was normal again, the guarded pool made an honest loan of ${fact("honest borrow guard", "Loan (CETES)")} CETES.`;
  } else if (copy.id === "live-mismatch") {
    panes = [pane(guard.before!, `Stored round, ${dayHm(Number(guard.before!.timestamp))} UTC`, "All checks passed then."),
      pane(guard.live!, `Live check, ${dayHm(startedAt)} UTC`, reasonsOf(guard.live!))];
    said = `<b>No dispute window and no arbiter.</b> The contract compared the two states in the reveal transaction and credited bond and reward, ${at("agent reveal").ts - at("agent commit").ts} s after the commit. The watcher and the reward pool are ours.`;
  } else {
    const step = { "stale-nav": "stale-nav refresh", "stolen-nav-key": "stolen-nav honest vote", "issuer-freeze": "issuer-freeze refresh" }[copy.id]!;
    panes = [pane(guard.before!, time("setup refresh"), "All checks pass."), pane(guard.after!, time(step), reasonsOf(guard.after!))];
  }

  const settled = replies["prediction.naive.settle"];
  if (settled) {
    outs.push(`<article class="box out"><h3>Without the guard <small>never checks the input</small></h3><p class="flow num plain">${settled.side!.toUpperCase()} at ${usd(settled.price!)}</p><p class="says">Market settled at expiry.</p>${
      list([["Perp position", perpWords[replies["perp.naive.liquidate"].status]], ["Call option", "settled, paid 0"]])}</article>`,
    `<article class="box out kept"><h3>With the guard <small>reads the guard</small></h3><p class="flow num">held</p><p class="says">Settlement deferred until the guard is normal.</p>${
      list([["Perp position", perpWords[replies["perp.guard.liquidate"].status]], ["Call option", "deferred"]])}</article>`);
  }
  if (challenge) {
    const { bond, reward, transactions: { reveal, finalize, outcome } } = challenge;
    const clock = (name: string) => `<span class="num">${time(name).slice(0, 8)}</span>`;
    const inReveal = (finalize ?? outcome) === reveal;
    outs.push(`<article class="box out won"><h3>The watcher <small>an agent that challenges bad prices</small></h3><p class="flow num">${token(bond!)} → ${token(BigInt(bond!) + BigInt(reward!))} <small>tUSDC</small></p><p class="says">Bond returned, plus a ${token(reward!)} tUSDC reward.</p>${
      list([["Committed", clock("agent commit")], ...(inReveal ? [["Revealed and upheld", clock("agent reveal")]]
        : [["Revealed", clock("agent reveal")], ["Upheld", clock("agent finalize")]]) as [string, string][]])}</article>`);
  }

  const span = `${dayYear(startedAt)}, ${hm(startedAt)}${copy.keys.length ? ` to ${hm(Date.parse(record.finishedAt) / 1000)}` : ""} UTC`;
  root.className = "rp short";
  root.innerHTML = `<div class="ba${panes.length === 3 ? " three" : ""}">${panes.join("<i></i>")}</div>
    ${outs.length ? `<div class="outs ${["one", "two", "three"][outs.length - 1]}">${outs.join("")}</div>` : ""}
    ${said && `<p class="said">${said}</p>`}
    <div class="side"><div class="list"><h3>${span}</h3>
      ${copy.keys.length ? `<ol class="steps">${copy.keys.flatMap(([name, title]) => {
        const { ts, tx } = steps.find(s => s.name === name) ?? {};
        return !ts || !tx ? [] : `<li><span class="go"><time class="num">${hms(ts)}</time><span>${esc(title)}</span></span>${txLink(tx, title)}</li>`;
      }).join("")}</ol>` : `<p class="said">This run only read the chain, so it has no transactions to list.</p>`}</div></div>`;
}

const actions: Record<string, string | ((e: WatcherEvent) => string)> = {
  set_sdex: "wrote the market feed price", set_mock_secondary: "wrote the second feed price",
  post_snapshot: "reported market depth", refresh: "refreshed the guard", observe_nav: "read the NAV",
  expiry_round: "read the round at expiry", commit: e => `committed a sealed claim, ${token(e.bond!)} tUSDC bond`,
  reveal: e => `revealed the claim: ${(claims[e.kind!] ?? e.kind!).toLowerCase()}`, finalize: "closed the dispute window",
  outcome: e => `challenge upheld, ${token(e.reward!)} tUSDC reward`, withdraw: e => `withdrew ${token(e.amount!)} tUSDC`,
};
const routine = new Set(["set_sdex", "set_mock_secondary", "post_snapshot", "refresh", "observe_nav", "expiry_round"]);

function told(e: WatcherEvent, { record }: Replay) {
  if (e.action === "settle") {
    if (e.id === record.markets?.naive) return "asked the unguarded market to settle";
    const deferred = chainEvents.some(c => c.tx === e.tx && c.event === "deferred");
    return `asked the guarded market to settle${deferred ? ": deferred" : ""}`;
  }
  const action = actions[e.action] ?? e.action;
  return typeof action === "function" ? action(e) : action;
}

export function renderAgents(root: HTMLElement, shown: { copy: RunCopy; replay: Replay }[]) {
  const entry = (e: WatcherEvent, replay: Replay) => {
    // Ledger time where there is a transaction, so this list and the replay agree to the second.
    const ts = replay.steps.find(s => s.tx === e.tx && e.tx !== null)?.ts ?? Date.parse(e.ts) / 1000;
    const text = told(e, replay);
    return `<li><time class="num">${hms(ts)}</time><span class="role ${esc(e.role)}">${esc(e.role)}</span><span class="what">${esc(text)}</span>${e.tx ? txLink(e.tx, text) : "<span></span>"}</li>`;
  };
  root.innerHTML = `<header><h2 id="h-ag">Agent activity</h2><p>From the run records. Times in UTC.</p></header>
    <p class="small">Three of our own agents: the reporter copies prices and depth on chain, the keeper refreshes rounds and asks markets to settle, the watcher files challenges.</p>
    <div class="log">${shown.filter(({ replay }) => replay.record.watcher.length).map(({ copy, replay }) => {
      const { finishedAt } = replay.record;
      // An agent with a fresh journal logs the outcomes of earlier runs again. They are not part of this one.
      const watcher = replay.record.watcher.filter(e => e.tx === null || replay.steps.some(s => s.tx === e.tx));
      const key = watcher.filter(e => !routine.has(e.action)), rest = watcher.filter(e => routine.has(e.action));
      const items = (events: WatcherEvent[]) => `<ol>${events.map(e => entry(e, replay)).join("")}</ol>`;
      return `<h3>${copy.name} <small>${day(replay.startedAt)}, ${hm(replay.startedAt)} to ${hm(Date.parse(finishedAt) / 1000)}</small></h3>${items(key)}${
        rest.length ? `<details><summary>${rest.length} routine updates and reads</summary>${items(rest)}</details>` : ""}`;
    }).join("")}</div>`;
}
