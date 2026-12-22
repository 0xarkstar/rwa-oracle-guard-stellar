import type { Attack, AttackStep, GuardAnswer } from "../data/playground";
import { badge, esc, txLink } from "./html";
import { say } from "./reasons";

// The three oracles and the progress of "Try the attack", as HTML. Every value comes from the decoded answer.
type Tone = "" | "idle" | "bad" | "careful" | "good";
const oracles = [
  ["One feed", "Reads the first feed."],
  ["Several feeds", "Compares both feeds with each other."],
  ["Feeds and issuer's value", "Compares both feeds with the issuer's value."],
];
const cards = (body: (i: number) => { tone: Tone; html: string }) => oracles.map(([name, reads], i) => {
  const { tone, html } = body(i);
  return `<article class="oracle ${tone}"><h3>${name}</h3><p class="reads">${reads}</p>${html}</article>`;
}).join("");
const amount = (text: string, room: number) => `<b class="num${text.length > room ? " long" : ""}">${text}</b>`;

export const asking = (words: string) => cards(() => ({ tone: "idle", html: `<p class="none-yet">${words}</p>` }));
export const waitingCards = () => cards(() => ({ tone: "", html: '<span class="sk"></span><span class="sk line"></span><span class="sk line"></span>' }));

// How far the two feeds are from the issuer's value.
export function distance(price: string, nav: string) {
  const off = (Number(price) / Number(nav) - 1) * 100, size = Math.abs(off);
  if (!off) return "The feeds match the issuer's value.";
  const text = off < 0 && size > 99 ? "more than 99" : size < 0.1 ? "less than 0.1"
    : (off < 0 ? Math.floor(size * 10 + 1e-6) / 10 : size).toLocaleString("en-US", { maximumFractionDigits: 1 });
  return `The feeds are ${text}% ${off > 0 ? "above" : "below"} the issuer's value.`;
}

const far = "NAV_DEVIATION", held = "FALLBACK_PRICE";
const others = ({ reasons, price }: GuardAnswer) => say(reasons.filter(r => r !== far && (r !== held || price !== null)));

export function answerCards(a: Attack) {
  const plain = a.guardWithoutNav, guard = a.guardWithNav, wrong = guard.state === "Halt" && guard.reasons.includes(far);
  const lend = (text: string) => `<p class="lend">${amount(`${text} USD`, 12)}<span>a pool would lend for 1 tUSTRY</span></p>`;
  const show = (price: string | null, state: string, why: string[], wouldLend: string) =>
    `<p class="served">${amount(price ?? "none", 8)}</p><p class="is">${state}</p><p class="why">${why.map(esc).join(" ")}</p>${lend(wouldLend)}`;
  const feeds = distance(a.attackPrice, a.nav);
  const all = [
    { tone: wrong ? "bad" : "", html: show(a.singleFeed.price, "No state. It always answers.", ["It repeats your price."], a.singleFeed.wouldLend) },
    { tone: wrong && plain.price !== null ? "bad" : "", html: show(plain.price, badge(plain.state),
      plain.reasons.length ? say(plain.reasons) : [`Both feeds say ${a.attackPrice}${wrong ? ", so nothing looks wrong" : ""}.`], plain.wouldLend) },
    { tone: guard.state === "Caution" ? "careful" : "good", html: show(guard.price, badge(guard.state),
      [feeds, ...(guard.state === "Caution" && guard.reasons.includes(far) ? ["The guard holds its price near that value."] : []), ...others(guard)], guard.wouldLend) },
  ] as { tone: Tone; html: string }[];
  return cards(i => all[i]);
}

// The one sentence to take away.
export function lesson(a: Attack) {
  const { guardWithoutNav: plain, guardWithNav: guard } = a, off = guard.reasons.includes(far);
  if (guard.state === "Halt" && off && plain.price !== null) {
    return "Two feeds agreed and were both wrong." + (Number(a.attackPrice) < Number(a.nav) ? " A price this low can get honest borrowers liquidated." : "");
  }
  if (guard.state === "Caution" && off) return "A small error, so the guard stays careful and limits the price.";
  if (guard.state === "Normal" && plain.state === "Normal") return "Close to the issuer's value, all three serve the price.";
  return "Three oracles, one transaction.";
}

export function spoken(a: Attack) {
  const one = (name: string, price: string | null, lend: string, state = "") =>
    `${name}: ${state && state + ", "}${price === null ? "no price" : `price ${price}`}, would lend ${lend} USD.`;
  return [lesson(a), one(oracles[0][0], a.singleFeed.price, a.singleFeed.wouldLend),
    one(oracles[1][0], a.guardWithoutNav.price, a.guardWithoutNav.wouldLend, a.guardWithoutNav.state),
    one(oracles[2][0], a.guardWithNav.price, a.guardWithNav.wouldLend, a.guardWithNav.state)].join(" ");
}

export type Progress = {
  step: AttackStep | "checking"; hash?: string; end: "running" | "done" | "failed";
  // Seconds, for the two parts that take time.
  funding: number; sending: number;
};
export const stepWords: Record<Progress["step"], string> = {
  funding: "The testnet faucet pays the fee", simulating: "Test run before sending", sending: "Sending to testnet",
  confirming: "Sent, waiting for the ledger", checking: "Asking for the same transaction",
};
export function progressList({ step, hash, end, funding, sending }: Progress) {
  const inFunding = step === "funding", now = end === "running" ? "now" : end === "failed" ? "fail" : "done";
  const row = (state: string, title: string, note: string, secs?: number) =>
    `<li class="${state}"><span>${title}<small>${note}</small></span>${secs === undefined ? "" : `<span class="num">${Math.round(secs)} s</span>`}</li>`;
  return row("done", "Account made", "Only in this tab") +
    row(inFunding ? now : "done", inFunding ? (end === "failed" ? "Account not ready" : "Funding the account") : "Account funded", stepWords.funding, funding) +
    (inFunding ? row("todo", "One transaction", end === "failed" ? "Not sent" : "Sets both feeds, asks three oracles")
      : row(now, "One transaction", end === "done" ? "Confirmed" : end === "failed" ? (hash ? "No result" : "Not sent") : stepWords[step], sending));
}
export const yours = (hash: string) => txLink(hash, "Your transaction");
