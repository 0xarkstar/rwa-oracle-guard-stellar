import type { BlendReplay } from "../data/blendReplay";
import { chainEvents } from "../data/chainEvents";
import { lasting, token, usd } from "../data/format";
import type { Chart, Hero, HeroStep } from "./hero";
import { hms } from "./html";

export function blendHero({ steps, record, outcome }: BlendReplay): Hero<Chart> {
  const find = (name: string) => {
    const step = steps.find(s => s.name === name);
    if (!step?.tx) throw new Error("The record has no step " + name);
    return { ts: step.ts, tx: step.tx, facts: step.facts };
  };
  const guardIs = (state: string) => {
    const event = chainEvents.find(e => e.event === "state_changed" && e.state === state && steps.some(s => s.tx === e.tx));
    if (!event) throw new Error(`No event says that the guard changed to ${state}`);
    return { ts: event.ts, tx: event.tx };
  };
  const { attacker } = outcome.blend, report = record.guard.after!;
  const challenge = record.challenges.find(c => c.transactions.commit)!;
  const bond = token(challenge.bond!), reward = token(challenge.reward!);

  const sweep = find("attacker buys out the asks"), pledge = find("attacker supplies tUSTRY naive");
  const offer = find("attacker offers tUSTRY"), trade = find("second attacker account buys"), feed = find("agent set_sdex");
  const halt = guardIs("Halt"), commit = find("agent commit"), reveal = find("agent reveal");
  const lent = find("attacker borrows CETES naive"), refused = find("attacker borrow refused guard");
  const maker = find("cleanup maker posts its asks again"), accept = find("agent finalize");
  const normal = guardIs("Normal"), honest = find("honest borrow guard");
  const back = chainEvents.find(e => e.event === "set_sep" && e.ts > halt.ts && steps.some(s => s.tx === e.tx));
  if (back?.event !== "set_sep") throw new Error("No transaction puts the feed back");

  const deposit = "Deposit (CETES)", pool = steps.find(s => s.lane === "naive" && deposit in s.facts)!.facts[deposit];
  const loan = lent.facts["Loan (CETES)"];
  const left = lent.facts["Left in pool (CETES)"], kept = refused.facts["Left in pool (CETES)"];
  const high = feed.facts.Price, held = usd(report.price), nav = usd(report.nav_usd!), good = honest.facts["Loan (CETES)"];
  const bought = sweep.facts["Bought (tUSTRY)"], paid = sweep.facts["Paid (tUSDC)"], pledged = pledge.facts["Collateral (tUSTRY)"];
  const own = trade.facts["Paid (tUSDC)"], traded = String(Number(own) / Number(high));

  const list: HeroStep[] = [
    { ...sweep, title: `Attacker buys all ${bought} tUSTRY on offer`,
      why: `It pays our market maker the posted prices, ${paid} tUSDC in all. No offer is left.` },
    { ...pledge, title: `${pledged} tUSTRY collateral in each pool`,
      why: `Each pool holds ${pool} CETES from the lender. Guarded pool:`,
      also: { tx: find("attacker supplies tUSTRY guard").tx, label: "Same collateral, guarded pool" } },
    { ...trade, title: `${traded} tUSTRY changes hands at ${high}`,
      why: `The attacker's first account offers it, its second buys it for ${own} tUSDC. The offer:`,
      also: { tx: offer.tx, label: "The attacker's offer" } },
    { ...feed, title: `The market feed now says ${high}`,
      why: "Our reporter agent writes the average price of the last 5 minutes. No other trade was in them." },
    { ...halt, title: "The guard halts and gives no price",
      why: `Its two sources disagree. Their middle value is ${Number(usd(report.median!)).toFixed(2)}, the NAV is ${nav}. The halt limit is 3%.` },
    { ...commit, title: `Watcher's challenge: ${bond} tUSDC bond`,
      why: `The claim: a thin market set this price. Revealed ${reveal.ts - commit.ts} s later:`,
      also: { tx: reveal.tx, label: "The revealed claim" } },
    { ...lent, title: `Unguarded pool lends ${loan} CETES`,
      why: `It counts ${pledged} tUSTRY as ${high} USD and keeps ${left} CETES. The gain is counted at the guard's prices.` },
    { ...refused, title: "Guarded pool refuses the same loan",
      why: "Without a price from the guard, the transaction fails on chain. No CETES leave the pool." },
    { ...maker, title: "Our market maker offers tUSTRY again",
      why: `It had posted no new offer for ${lasting(maker.ts - sweep.ts)}, since the attacker bought the last ones.` },
    { ...accept, title: `Challenge upheld: ${reward} tUSDC reward`,
      why: "Nobody disputed the claim. The contract credits the watcher's bond and reward." },
    { ...normal, title: "The guard is back to normal",
      why: `The feed is back at ${usd(back.price)}. The halt lasted ${lasting(normal.ts - halt.ts)}.` },
    { ...honest, title: `Honest loan of ${good} CETES`,
      why: `Another account of ours borrows from the guarded pool. tUSTRY is at ${held} again.` },
  ].map(({ ts, tx, title, why, also }: HeroStep) => ({ ts, tx, title, why, also }));

  const at = (ts: number) => `<span class="num">${hms(ts)}</span>`;
  return {
    steps: list,
    chart: {
      segments: [[sweep.ts - 11, pledge.ts + 9], [offer.ts - 5, maker.ts + 9], [accept.ts - 5, honest.ts + 9]],
      levels: [Number(held), Number(high)], range: [0.95, 10.6], cut: [1.07, 9.4],
      band: [Number(nav) * 0.97, Number(nav) * 1.03], bandLabel: "NAV ±3%", start: Number(held),
      feed: { ts: feed.ts, price: Number(high), backTs: back.ts }, haltTs: halt.ts, normalTs: normal.ts,
      marks: [
        { ts: sweep.ts, on: Number(held), label: "buys all offers", tone: "plain", shape: "diamond" },
        { ts: trade.ts, on: Number(high), label: "attacker's trade", tone: "plain", shape: "diamond" },
        { ts: commit.ts, on: Number(held), label: "challenge filed", tone: "watch" },
        { ts: lent.ts, on: Number(high), label: `${loan} CETES lent`, tone: "naive" },
        { ts: refused.ts, on: Number(held), label: "loan refused", tone: "guard" },
        { ts: maker.ts, on: Number(held), label: "", tone: "plain" },
        { ts: accept.ts, on: Number(held), label: "challenge upheld", tone: "watch" },
        { ts: normal.ts, on: Number(held), label: "normal again", tone: "guard" },
        { ts: honest.ts, on: Number(held), label: `${good} CETES lent`, tone: "guard" },
      ],
    },
    cards: [
      {
        title: "Without the guard", note: "reads the feed:", tone: "naive",
        start: {
          className: "", reads: held, flow: `${pool} → ?`, unit: "CETES", says: `The lender put ${pool} CETES into this pool.`,
          rows: { Loan: { text: "not yet" }, "Attack needs": { text: "not yet" }, "Gain before fees": { text: "not yet" } },
        },
        changes: [
          { ts: feed.ts, reads: high },
          { ts: lent.ts, className: "paid", flow: `${pool} → ${left}`,
            says: `It lent as if ${pledged}\u00a0tUSTRY were worth ${high}\u00a0USD, not ${nav}.`,
            rows: {
              Loan: { text: "paid out", tx: lent.tx, done: true },
              "Attack needs": { text: `${attacker.capital!.amount} tUSDC`, done: true },
              "Gain before fees": { text: `${Number(attacker.net.amount).toFixed(2)} USD`, done: true },
            } },
          { ts: back.ts, reads: usd(back.price) },
        ],
      },
      {
        title: "With the guard", note: "reads the guard:", tone: "guard",
        start: {
          className: "", state: "Normal", reads: held, flow: `${pool} → ?`, unit: "CETES", says: `The lender put ${pool} CETES into this pool.`,
          rows: { Loan: { text: "not yet" }, "Price then": { text: "not yet" } },
        },
        changes: [
          { ts: halt.ts, state: "Halt", reads: "no price", says: "The guard has halted. No price to lend against." },
          { ts: refused.ts, className: "kept", flow: `${pool} → ${kept}`, says: "The same request is refused. The lender's CETES stay.",
            rows: { Loan: { text: "failed on chain", tx: refused.tx, done: true }, "Price then": { text: "none, in HALT", done: true } } },
          { ts: normal.ts, state: "Normal", reads: held },
        ],
      },
      {
        title: "After the halt", note: "the guarded pool lends again", tone: "guard",
        start: {
          className: "", flow: "0", unit: "CETES lent", says: "No loan from the guarded pool yet.",
          rows: { "Halt lasted": { text: "not yet" }, "Normal again": { text: "not yet" }, Loan: { text: "not yet" } },
        },
        changes: [
          { ts: normal.ts, says: "The price is back, so the pool can lend.",
            rows: { "Halt lasted": { text: lasting(normal.ts - halt.ts), done: true }, "Normal again": { text: at(normal.ts), done: true } } },
          { ts: honest.ts, className: "won", flow: good, says: "The guard's price is back, and an honest loan goes through.",
            rows: { Loan: { text: "paid out", tx: honest.tx, done: true } } },
        ],
      },
    ],
  };
}
