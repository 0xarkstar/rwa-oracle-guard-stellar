import { causeOf, doubts, lost, pools, type Board, type Outcome, type Pool, type Story, type Try } from "../data/desk";
import { badge, dayYear, esc, txLink } from "./html";
import { say } from "./reasons";
import { afterFall, four, gap, percent, texts, typedPrice, whole } from "./words";

// One attack on the three pools as HTML. Every number and every reason comes from the contract's answer.
export const names: Record<Pool, string> = { market: "Market price only", value: "Published value only", both: "Compares both" };
const short: Record<Pool, string> = { market: "Market only", value: "Value only", both: "Compares" };
export const heads: Record<Pool, string> = { market: "Two feeds of its market price.", value: "What the token is said to be worth.", both: afterFall.head };
const said: Record<Story, (price: string) => string> = { high: price => `a false market price, ${price}`, fall: price => `a real fall to ${price}, not published yet` };

// Nobody is turned away by this: the pool lends nearly the same.
const nearly = (limit: bigint, asked: bigint) => limit * 100n >= asked * 95n;

export type Cells = { happened: string; tones: string[]; reads: string[]; price: string[]; rest: string[]; after: string };
const each = <T>(cell: (pool: Pool) => T) => pools.map(cell);

function squares(share: number) {
  const on = Math.round(share * 100);
  return `<div class="sq" aria-hidden="true">${Array.from({ length: 100 }, (_, i) => `<i${i < on ? ' class="on"' : ` style="--n:${100 - i}"`}></i>`).join("")}</div>`;
}
// `cash` is what the pool held before. `left` is null while nobody knows.
function rest(cash: bigint | null, left: bigint | null, words: string) {
  if (cash === null) return `<p class="endsay">${words}</p>`;
  const share = left === null ? 1 : Number(left) / Number(cash);
  return `${squares(share)}<p class="end num"><span class="dk">${whole(cash)} → ${left === null ? "?" : whole(left)}</span><span class="ph">${left === null ? "?" : Math.round(share * 100) + "%"}</span></p>
    <p class="endsay">${left === null ? "" : `<span class="ph">${whole(left)} left during the try.</span> `}${words}</p>`;
}
// `note` says what is wrong with a price, or that it is the real one. `misleads` marks the wrong one.
type Read = { price: string; note: string; misleads: boolean };
const line = (label: string, read: Read | null) => `<li class="${read === null ? "off" : read.misleads ? "hi" : "is"}"><span>${label}</span>${
  read === null ? "<span>not read</span>" : `<span><em>${read.note}</em> <span class="num">${read.price}</span></span>`}</li>`;
function list(pool: Pool, story: Story, market: string, value: string) {
  const fall = story === "fall";
  return `<p class="who ph">${short[pool]}</p><ul class="src">${line("Market price", pool === "value" ? null : { price: market, note: fall ? "real" : "false", misleads: !fall })}${
    line("Published value", pool === "market" ? null : { price: value, note: fall ? "old" : "", misleads: fall })}</ul>`;
}
const caption = (whose: string, story: Story, price: string, hash: string | undefined, label: string) => {
  const link = hash && txLink(hash, label);
  return `<b>${whose}: ${said[story](`<span class="num">${price}</span>`)}</b>${link ? `<span>${texts.oneTx}: ${link}</span>` : ""}`;
};

// The visitor's try before its answer. The honest prices are the last ones that the page read.
export function waitingCells({ story, price, hash, late, board, cash }: {
  story: Story; price: bigint; hash?: string; late: boolean; board: Board | null; cash: Try["cash"];
}): Cells {
  return {
    happened: caption("Your try", story, typedPrice(price), hash, "Your try"), tones: each(() => "plainly open"),
    reads: each(pool => list(pool, story, typedPrice(price), board ? four(board.value.price) : "…")),
    price: each(() => '<b class="num">…</b>'), rest: each(pool => rest(cash?.[pool] ?? null, null, late ? "Answer not known yet." : "Waiting for the answer.")), after: "",
  };
}

// The largest loan at this price, from the contract's own limit for the higher of the two prices.
const limitOf = ({ honestLimit, market, value }: Outcome, price: bigint) => honestLimit * price / (market.price > value.price ? market.price : value.price);
const causeIn = (o: Outcome) => causeOf(o.pools.both.price, o.guards.both, o.story === "fall");

const honestly = ({ honestLoan: { asked, paid }, pools: { both } }: Outcome) => `Honest loan of ${whole(asked)}: ${paid ? "paid" : both.price === null ? "paused" : "refused"}.`;

// A recorded try in short, so that both stories fit on the screen before a visitor makes one. It names its own price.
export function recordedCells({ hash, outcome: o }: Try) {
  return {
    happened: caption(`Earlier try, recorded ${dayYear(o.timestamp)}`, o.story, typedPrice(o.attackPrice), hash, "Recorded try"),
    tones: each(pool => lost(o, pool) ? "bad" : o.pools[pool].paid ? "plainly" : "good"),
    cells: each(pool => {
      const { price, paid } = o.pools[pool];
      return `<p class="who ph">${short[pool]}</p><p class="did">${paid ? `Paid out ${whole(paid)}` : "Refused"}</p><p class="by">${
        price === null ? "No price." : `Price used: ${price === o.attackPrice ? typedPrice(price) : four(price)}.`}${paid ? ` The collateral is worth ${whole(o.worth)}.` : ""}${pool === "both" ? ` ${honestly(o)}` : ""}</p>`;
    }),
  };
}

export function answerCells({ hash, outcome: o }: Try, mine: boolean, cash: Try["cash"], board: Board | null): Cells {
  const show = (price: bigint) => price === o.attackPrice ? typedPrice(price) : four(price);
  const why = (pool: Pool) => {
    const { price } = o.pools[pool];
    if (pool !== "both") return price === null ? "It gave no price." : "Nothing to check it against.";
    const cause = causeIn(o);
    if (cause === "fall") return afterFall.waits(board);
    if (cause === "earlier") return `${afterFall.remembered}.`;
    if (price === null) return say(doubts(o.guards.both)).map(esc).join(" ");
    if (price === o.attackPrice) return price < o.value.price ? "The market price is lower." : price === o.value.price ? "Both are the same." : "The market price, close to the published value.";
    // The guard can still hold the value of the copy before this one, which differs in the last decimals.
    return Math.abs(gap(price, o.value.price)) < 5e-5 ? "The published value is lower." : `Held ${percent(gap(price, o.value.price))} ${price < o.value.price ? "below" : "above"} the published value.`;
  };
  const refused = (pool: Pool) => {
    const { price, refusal } = o.pools[pool];
    if (price === null) return "No price, no loan.";
    // InvalidHf, the pool's own limit for a loan.
    if (refusal !== 1205) return refusal ? `Blend's error ${refusal}.` : "Without an error number.";
    const limit = whole(limitOf(o, price));
    return limit === whole(o.asked) ? `Just above its limit of ${limit}.` : `Its limit is ${limit}${nearly(limitOf(o, price), o.asked) ? ", nearly as much" : ""}.`;
  };
  const paid = (pool: Pool) => o.pools[pool].paid;
  return {
    happened: caption(mine ? "Your try" : "Recorded try", o.story, typedPrice(o.attackPrice), hash, mine ? "Your try" : "Recorded try"),
    tones: each(pool => lost(o, pool) ? "bad" : paid(pool) ? "plainly" : "good"),
    reads: each(pool => list(pool, o.story, typedPrice(o.attackPrice), show(o.value.price))),
    price: each(pool => {
      const { price } = o.pools[pool];
      return `<b class="num">${price === null ? "none" : show(price)}</b><small class="ph">price used</small>${price === null ? badge("Halt") : ""}<span>${why(pool)}</span>`;
    }),
    rest: each(pool => rest(cash?.[pool] ?? null, cash && cash[pool] - paid(pool),
      (paid(pool) ? `Paid out ${whole(paid(pool))}.` : `Refused. <span>${refused(pool)}</span>`)
      + (pool === "both" ? `<br>${honestly(o)}` : ""))),
    after: mine ? lesson(o, board) : "",
  };
}

// The one sentence to take away, by what the pools did and not by what was asked for.
export function lesson(o: Outcome, board: Board | null) {
  const { both } = o.pools, dollars = (n: bigint) => `${whole(n)} dUSD`, loser = pools.find(pool => lost(o, pool)), fall = o.story === "fall";
  // The try's own answer decides, and not our copies of this moment: the contract gives a staged price the present time.
  const cause = causeIn(o), cost = cause === "copy" ? afterFall.nextCopy : cause === "fall" ? afterFall.paused(board) : cause === "earlier" ? afterFall.steady : "";
  if (lost(o, "both")) return `<b>The comparing pool paid too much as well. Its lenders would lose ${dollars(lost(o, "both"))}.</b>`;
  if (both.paid) return "<b>A small error gets through.</b> The loan stays below what the collateral is worth.";
  if (!loser) {
    // A fall that the collateral still covers: too large a loan, but no loss yet.
    if (o.pools.value.paid && fall) return `<b>The pool that trusted the published value alone lent ${whole(o.asked)} where the real price allows ${whole(limitOf(o, o.attackPrice))}.</b> The collateral, worth ${whole(o.worth)}, still covers it.${cost}`;
    const limit = both.price === null ? 0n : limitOf(o, both.price);
    // A price this near is no attack worth the name, and the pool does not stop.
    if (o.honestLoan.paid && nearly(limit, o.asked)) return `<b>The comparing pool refused ${whole(o.asked)} but would lend ${whole(limit)}, nearly as much.</b> At a price this close to the real one it goes on lending.`;
    return `<b>The comparing pool refused this request.${both.price === null ? " It had no price." : ` Its limit is ${whole(limit)}.`}</b>${cost}`;
  }
  const start = `<b>Lenders of the pool that trusted ${loser === "market" ? "the market" : "the published value"} alone would lose ${dollars(lost(o, loser))}. The comparing pool refused that loan`;
  return `${start}${o.honestLoan.paid ? " and still served the honest one" : ""}.</b> The large loan was ${whole(o.asked)}, its collateral is ${fall ? "now " : ""}worth ${whole(o.worth)}.${cost}`;
}

export const spoken = (o: Outcome) => each(pool => `${names[pool]}: ${o.pools[pool].paid ? `paid ${whole(o.pools[pool].paid)} dUSD` : "refused"}.`).join(" ");
