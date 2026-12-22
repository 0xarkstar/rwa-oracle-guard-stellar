import { chainEvents } from "../data/chainEvents";
import { bucketSecs, token, usd } from "../data/format";
import type { Replay } from "../data/replay";
import type { Chart, Hero, HeroStep } from "./hero";
import { hms, pct } from "./html";

// Terms of the call series and the twin markets of this run, as stored in their contracts.
// The series sold 10 calls with a cap of 0.1 tUSDC each.
const strike = "1.01";

export function pumpHero({ steps, record, outcome }: Replay): Hero<Chart> {
  const markets = record.markets!, challenge = record.challenges[0], report = record.guard.after!;
  const find = (name: string, tx?: string) => {
    const step = steps.find(s => s.name === name && (tx === undefined || s.tx === tx));
    if (!step?.tx) throw new Error("The record has no step " + name);
    return { ts: step.ts, tx: step.tx };
  };
  const settle = (id: string) =>
    find("agent settle", record.watcher.find(e => e.action === "settle" && e.id === id)!.tx!);
  const bet = (side: string) => {
    const event = chainEvents.find(e => e.event === "bet" && e.market === markets.naive && e.side === side);
    return token(event?.event === "bet" ? event.amount : 0n);
  };
  const halted = chainEvents.find(e =>
    e.event === "state_changed" && e.state === "Halt" && steps.some(s => s.tx === e.tx))!;

  const [yes, no] = [bet("Yes"), bet("No")];
  const bond = token(challenge.bond!), reward = token(challenge.reward!);
  const back = token(BigInt(challenge.bond!) + BigInt(challenge.reward!));
  const claimed = outcome.claim!.amount, called = outcome.naive!.exercise.amount!;
  const high = outcome.naive!.prediction.price!, held = usd(report.price), nav = usd(report.nav_usd!);
  const off = pct(Number(report.median) / Number(report.nav_usd) - 1, 0).slice(1);

  const bets = find("predictionMarket.bet naive No"), trade = find("thin-pump"), feed = find("agent set_sdex");
  const halt = find("agent post_snapshot", halted.tx), defer = settle(markets.guard), settled = settle(markets.naive);
  const commit = find("agent commit"), reveal = find("agent reveal"), accept = find("agent finalize");
  const perp = find("perpLite.liquidate naive"), claim = find("predictionMarket.claim naive Yes");
  const call = find("optionLite.exercise naive");
  const refusal = find("perpLite.liquidate guard").tx, callDefer = find("optionLite.settle guard").tx;
  // The runner asks the perps only after the expiry round has closed.
  const closes = Number(report.timestamp) + bucketSecs;

  const list: HeroStep[] = [
    { ...bets, title: `Same bets in both: ${yes} on YES, ${no} on NO`,
      why: `YES wins if tUSTRY is above ${strike} in the 23:00 round. A round is 5 minutes. Guarded bet:`,
      also: { tx: find("predictionMarket.bet guard No").tx, label: "Same bet, guarded market" } },
    { ...trade, title: `0.12 tUSDC buys 0.1 tUSTRY at ${high}`,
      why: `In one transaction our market maker raised its offers to ${high} and our trader bought.` },
    { ...feed, title: `The market feed now says ${high}`,
      why: "Our reporter agent copies the average traded price, so it repeats the trade." },
    { ...halt, title: "The guard halts and gives no price",
      why: `Its two sources disagree. Their median, the middle value, is ${off} above NAV. The halt limit is 3%.` },
    { ...defer, title: "Guarded market defers",
      why: "The guard gives no price for this round, so there is nothing to settle on." },
    { ...commit, title: `Watcher's challenge: ${bond} tUSDC bond`,
      why: "The watcher seals its claim first, so nobody can copy it." },
    { ...reveal, title: "Claim revealed: a thin market",
      why: "The claim: a thin market set this price. Anyone has 5 minutes to dispute it." },
    { ...settled, title: `Unguarded market settles YES at ${high}`, why: "It reads the feed and nothing else." },
    { ...perp, title: "Unguarded perp liquidates a short",
      why: `The 23:00 round closed at ${hms(closes)}, so our script asked both perps. Guard's refusal:`,
      also: { tx: refusal, label: "Guard's refusal" } },
    { ...claim, title: `The YES bettor collects ${claimed} tUSDC`, why: `${yes} staked, plus the ${no} tUSDC from the NO side.` },
    { ...call, title: `Unguarded calls pay out ${called} tUSDC`,
      why: `Calls pay above the strike, ${strike}, at expiry, 23:00. 10 calls, each capped at 0.1. Guarded:`,
      also: { tx: callDefer, label: "Guarded call defers" } },
    { ...accept, title: `Challenge upheld: ${reward} tUSDC reward`,
      why: "Nobody disputed the claim. The contract credits the watcher's bond and reward." },
  ];

  const at = (ts: number) => `<span class="num">${hms(ts)}</span>`;
  return {
    steps: list,
    chart: {
      segments: [[bets.ts - 11, bets.ts + 9], [trade.ts - 6, settled.ts + 9], [closes, accept.ts + 9]],
      levels: [1, 1.1, 1.2], range: [0.96, 1.24], band: [Number(nav) * 0.97, Number(nav) * 1.03], bandLabel: "NAV ±3%",
      start: Number(held), feed: { ts: feed.ts, price: Number(high) }, haltTs: halt.ts,
      marks: [
        { ts: trade.ts, on: Number(high), label: "0.12 tUSDC trade", tone: "plain", shape: "diamond" },
        { ts: commit.ts, on: Number(held), label: "challenge filed", tone: "watch" },
        { ts: reveal.ts, on: Number(held), label: "claim revealed", tone: "watch" },
        { ts: settled.ts, on: Number(high), label: "settles YES", tone: "naive" },
        { ts: perp.ts, on: Number(high), label: "liquidated", tone: "naive" },
        { ts: claim.ts, on: Number(high), label: `${claimed} tUSDC paid out`, tone: "naive" },
        { ts: call.ts, on: Number(high), label: `calls pay ${called} tUSDC`, tone: "naive" },
        { ts: accept.ts, on: Number(held), label: "challenge upheld", tone: "watch" },
      ],
    },
    cards: [
      {
        title: "Without the guard", note: "reads the feed:", tone: "naive",
        start: {
          className: "", reads: held, flow: `${yes} → ?`, unit: "tUSDC", says: `${yes} staked on YES.`,
          rows: { "Perp short": { text: "open" }, "Call option": { text: "open" } },
        },
        changes: [
          { ts: feed.ts, reads: high },
          { ts: settled.ts, says: `Settled YES at ${high}. The payout is ready to collect.` },
          { ts: perp.ts, rows: { "Perp short": { text: "liquidated", tx: perp.tx, done: true } } },
          { ts: claim.ts, className: "paid", flow: `${yes} → ${claimed}`,
            says: "The YES bettor is paid on a price that two of our accounts made." },
          { ts: call.ts, rows: { "Call option": { text: `paid ${called} tUSDC`, tx: call.tx, done: true } } },
        ],
      },
      {
        title: "With the guard", note: "reads the guard:", tone: "guard",
        start: {
          className: "", state: "Normal", reads: held, flow: `${yes} → ?`, unit: "tUSDC", says: `${yes} staked on YES.`,
          rows: { "Perp short": { text: "open" }, "Call option": { text: "open" } },
        },
        changes: [
          { ts: halt.ts, state: "Halt", reads: "no price", says: "The guard has halted. No price to settle on." },
          { ts: defer.ts, className: "kept", flow: `${yes} → held`, unit: "",
            says: "The same bet. Settlement is deferred and nobody is paid." },
          { ts: perp.ts, rows: { "Perp short": { text: "not liquidated", tx: refusal, done: true } } },
          { ts: call.ts, rows: { "Call option": { text: "deferred", tx: callDefer, done: true } } },
        ],
      },
      {
        title: "The watcher", note: "an agent that challenges bad prices", tone: "watch",
        start: {
          className: "", flow: "0", unit: "tUSDC at stake", says: "No challenge filed yet.",
          rows: { Committed: { text: "not yet" }, Revealed: { text: "not yet" }, Upheld: { text: "not yet" } },
        },
        changes: [
          { ts: commit.ts, flow: `${bond} → ?`, unit: "tUSDC", says: `${bond} tUSDC bonded on its claim.`,
            rows: { Committed: { text: at(commit.ts), done: true } } },
          { ts: reveal.ts, rows: { Revealed: { text: at(reveal.ts), done: true } } },
          { ts: accept.ts, className: "won", flow: `${bond} → ${back}`, says: `Bond returned, plus a ${reward} tUSDC reward.`,
            rows: { Upheld: { text: at(accept.ts), done: true } } },
        ],
      },
    ],
  };
}
