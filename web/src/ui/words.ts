import { priceUnit, tokenUnit, type Board, type Outcome, type Pool } from "../data/desk";
import { usd } from "../data/format";
import { ruleLimits } from "./html";

// Numbers of the desk as text. Prices have 14 decimals, amounts 7.
const grouped = (n: number, places: number) => n.toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: places });
export const whole = (amount: bigint) => grouped(Number(amount) / Number(tokenUnit), 0);
export const cents = (amount: bigint) => grouped(Number(amount) / Number(tokenUnit), 2);
export const four = (price: bigint) => grouped(Number(price) / Number(priceUnit), 4);
// A price that somebody typed: as typed, but never longer than its column.
export function typedPrice(price: bigint) {
  const text = usd(price);
  if (text.length <= 6) return text;
  return price < priceUnit / 10_000n ? "<0.0001" : String(Number(four(price).replaceAll(",", ""))).replace(/^(\d+)$/, "$1.00").replace(/^(\d+\.\d)$/, "$10");
}
export function percent(share: number) {
  const size = Math.abs(share * 100);
  return (size < 1 ? size.toFixed(2) : size < 10 ? size.toFixed(1) : grouped(size, 0)) + "%";
}
export const worth = (amount: bigint, price: bigint) => amount * price / priceUnit;
export const gap = (market: bigint, value: bigint) => Number(market) / Number(value) - 1;

// "4 days", "4 hours", "30 minutes".
export function long(secs: number) {
  if (secs >= 172_800) return `${Math.round(secs / 86_400)} days`;
  const [n, unit] = secs < 3600 ? [Math.round(secs / 60), "minute"] : [Math.round(secs / 360) / 10, "hour"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

// What the first screen can tell before testnet answers: the prices and the pool's settings of the recorded try.
export type Basis = { market: bigint; value: bigint; price: bigint | null; share: number };
export function basisOf(outcome: Outcome): Basis {
  const market = outcome.market.price, value = outcome.value.price;
  const share = Number(outcome.honestLimit) / Number(worth(outcome.collateral, market > value ? market : value));
  return { market, value, price: market < value ? market : value, share: Math.round(share * 1000) / 1000 };
}

export const texts = {
  oneTx: "One transaction, all three pools",
  restored: "Every try pays its loans back and restores the real prices in the same transaction, so the pools are full again.",
  down: "The test network is not answering",
  late: "Sent, but no answer yet",
  nothing: "Nothing was sent.",
  recorded: "The recorded tries on this page need no network.",
  // The contract takes no try whose price would leave a trace in the guard.
  tooOld: "The market price we copied is too old for this attack. Try again after the next copy. Nothing changed.",
  tooClose: "This price is too close to the published value just now. The contract could not take it back completely, so it refused the try and nothing changed. Pick one further away.",
};

// Everything the page says about the comparing pool's rule after a sudden fall stands here, so that it changes with the rule in one place.
// The rule is contracts/collateral_price. The times come from its settings. Without them the texts say it without numbers.
const waiting = (board: Board | null) => board?.waitSecs ? long(board.waitSecs) : null;
const steady = (board: Board | null) => board?.windowSecs ? long(board.windowSecs) : null;
// What the three pools hold. Open loans of visitors take a little from the comparing pool.
export function depth(cash: Record<Pool, bigint>) {
  const all = Object.values(cash), near = all.map(n => (n / 10n ** 7n + 500n) / 1000n * 1000n);
  if (all.every(n => whole(n) === whole(all[0]))) return `${whole(all[0])} dUSD each`;
  return near.every(n => n === near[0]) ? `about ${whole(near[0] * 10n ** 7n)} dUSD each` : `with ${all.map(whole).join(", ")} dUSD`;
}

// The age of a price on mainnet. It counts for as long as the desk's contracts say, which nobody knows before they answer.
export const tooOld = (ageSecs: number, limitSecs?: number) => limitSecs !== undefined && ageSecs > limitSecs;

export const afterFall = {
  // Under "Compares both", and in the first lines of the page.
  head: "Checks one against the other.",
  lead: "compares the token's market price with its published value and does not lend on the higher one when they are far apart",
  // Not all of them. The link goes to the list in contracts/README.md.
  stillFools: (board: Board | null) => `What can still fool it: both prices false together, a false market price after a real fall that nobody recorded, or a false low price held for ${
    waiting(board) ?? "long enough"}. <a href="${ruleLimits}" target="_blank" rel="noopener">All known limits</a>`,
  waits: (board: Board | null) => `The market fell suddenly. No price until it recovers${waiting(board) ? ` or the fall has lasted ${waiting(board)}` : ""}.`,
  cost: (board: Board | null) => `After a sudden fall there are no new loans and no liquidations until the market has recovered, or the fall has lasted ${
    waiting(board) ?? "long enough"} and the price is steady. Lenders carry that risk. The same happens while our copies are too old. A false low price held that long can liquidate a borrower.`,
  paused: (board: Board | null) => ` The cost: new loans and liquidations pause there until the market recovers${waiting(board) ? ` or the fall has lasted ${waiting(board)}` : ""}, honest ones too.`,
  steady: " The cost: new loans and liquidations pause there until the prices since a fall are steady again, honest ones too.",
  nextCopy: " A price was too old for the comparing pool. New loans start again there with the next copy.",
  refused: "The market price fell suddenly, so loans are paused.",
  title: "Loans pause while a fall is new",
  text: (board: Board) => `<b>A sudden fall can be false or real, and the pool cannot know yet.</b> New loans start again when the market has recovered${
    waiting(board) ? `, or at the lower price once the fall has lasted ${waiting(board)} and the price is steady` : ""}.`,
  // The market is back, but the prices since the fall still differ too much.
  remembered: "The pool still remembers a fall",
  settling: (board: Board) => `The market is no longer far below the published value, but the pool still remembers its fall. New loans start again when the prices of the last ${steady(board)} are within ${board.dropBps / 100}% of each other.`,
  // Up to the limit for a fall the guard does not follow the market: it stops at `nearBps` below the published value.
  rule: (board: Board) => `If the market falls up to ${board.haltBps / 100}% below the published value, the comparing pool's price stops at ${board.nearBps / 100}% below it. If it falls further, there is no price until it recovers${
    waiting(board) ? ` or the fall has lasted ${waiting(board)}` : ""}.`,
  // The two parts of the bar under the gap.
  zones: ["pauses", "lends"],
};

const written = new WeakMap<Element, string>();
// Replaces the content when it changed. The focus moves to `next` only if it was on what is replaced:
// somebody who moved on is left alone.
export function draw(root: HTMLElement, html: string, next?: string) {
  if (written.get(root) === html) return;
  const had = root.contains(document.activeElement);
  root.innerHTML = html;
  written.set(root, html);
  if (had && next) root.querySelector<HTMLElement>(next)?.focus({ preventScroll: true });
}

// Somebody who keeps pressing must not start the next action with the press that was meant for the last one.
// So the buttons rest for a moment after an answer, and they look like it: `buttons` finds them.
export function quiet(buttons: () => Iterable<Element>, ms = 1500) {
  let resting = false, timer: ReturnType<typeof setTimeout> | undefined;
  return {
    start() {
      clearTimeout(timer);
      resting = true;
      this.show();
      timer = setTimeout(() => {
        resting = false;
        for (const button of buttons()) button.removeAttribute("aria-disabled");
      }, ms);
    },
    // After every drawing, because a new button does not know that it rests.
    show() { if (resting) for (const button of buttons()) button.setAttribute("aria-disabled", "true"); },
    // True while presses do not count. Each one starts the time again.
    pressed() {
      if (resting) this.start();
      return resting;
    },
  };
}
