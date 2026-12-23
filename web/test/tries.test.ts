import { afterEach, expect, it, vi } from "vitest";
import { causeOf, decodeOutcome, type Board, type StoredOutcome, type Try } from "../src/data/desk";
import { answerCells, lesson, recordedCells, spoken, waitingCells } from "../src/ui/tries";
import { afterFall, basisOf, depth, four, long, percent, quiet, tooOld, typedPrice } from "../src/ui/words";
import { outcome, token, unit } from "./fixtures/desk.mjs";

const board = { waitSecs: 7_200, market: { price: 108297600000000n }, value: { price: 108437500000000n } } as Board;
const cash = { market: 2_000_000n * token, value: 2_000_000n * token, both: 2_000_000n * token };
const at = (price: number) => BigInt(Math.round(price * 1e4)) * unit / 10_000n;
const made = (price: number, change: Partial<StoredOutcome> = {}): Try =>
  ({ hash: "ab".repeat(32), cash: null, outcome: decodeOutcome({ ...outcome(at(price)), ...change }) });
const plain = (html: string) => html.replace(/<span class="ph">.*?<\/span>|<small class="ph">.*?<\/small>|<p class="who ph">.*?<\/p>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1").trim();
const told = (price: number, b: Board | null = board) => {
  const found = made(price), cells = answerCells(found, true, cash, b);
  return { tones: cells.tones, price: cells.price.map(plain), rest: cells.rest.map(plain), reads: cells.reads.map(plain), happened: plain(cells.happened), after: plain(cells.after) };
};

it("tells a false high market price", () => {
  const { tones, price, rest, reads, happened, after } = told(10);
  expect(happened).toBe("Your try: a false market price, 10.00 One transaction, all three pools: abab…abab");
  expect(tones).toEqual(["bad", "good", "good"]);
  expect(reads).toEqual(["Market price false 10.00 Published value not read", "Market price not read Published value 1.0844", "Market price false 10.00 Published value 1.0844"]);
  expect(price).toEqual(["10.00 Nothing to check it against.", "1.0844 Nothing to check it against.", "1.0844 The published value is lower."]);
  expect(rest).toEqual(["2,000,000 → 1,028,010 Paid out 971,990.", "2,000,000 → 2,000,000 Refused. Its limit is 105,400.", "2,000,000 → 2,000,000 Refused. Its limit is 105,400. Honest loan of 105,264: paid."]);
  expect(after).toBe("Lenders of the pool that trusted the market alone would lose 842,033 dUSD. The comparing pool refused that loan and still served the honest one. The large loan was 971,990, its collateral is worth 129,957.");
});

it("tells a real fall that the published value has not followed", () => {
  const { tones, price, rest, reads, happened, after } = told(0.5);
  expect(happened).toBe("Your try: a real fall to 0.50, not published yet One transaction, all three pools: abab…abab");
  expect(tones).toEqual(["good", "bad", "good"]);
  expect(reads).toEqual(["Market price real 0.50 Published value not read", "Market price not read Published value old 1.0844", "Market price real 0.50 Published value old 1.0844"]);
  expect(price).toEqual(["0.50 Nothing to check it against.", "1.0844 Nothing to check it against.", "none Halt The market fell suddenly. No price until it recovers or the fall has lasted 2 hours."]);
  expect(rest).toEqual(["2,000,000 → 2,000,000 Refused. Its limit is 48,600.", "2,000,000 → 1,894,600 Paid out 105,400.", "2,000,000 → 2,000,000 Refused. No price, no loan. Honest loan of 48,600: paused."]);
  expect(after).toBe("Lenders of the pool that trusted the published value alone would lose 45,400 dUSD. The comparing pool refused that loan. The large loan was 105,400, its collateral is now worth 60,000. The cost: new loans and liquidations pause there until the market recovers or the fall has lasted 2 hours, honest ones too.");
  // Without a waiting time from the contract none is told.
  const unknown = told(0.5, null);
  expect(unknown.price[2]).toBe("none Halt The market fell suddenly. No price until it recovers.");
  expect(unknown.after).toMatch(/liquidations pause there until the market recovers, honest ones too\.$/);
});

it("shows a loss at the smaller of the two offered falls too", () => {
  const { tones, after } = told(0.8);
  expect(tones).toEqual(["good", "bad", "good"]);
  expect(after).toMatch(/would lose 9,400 dUSD\..*its collateral is now worth 96,000\./);
});

it("claims no loss while the fallen collateral still covers the loan", () => {
  const { tones, after } = told(1);
  expect(tones).toEqual(["good", "plainly", "good"]);
  expect(after).toMatch(/^The pool that trusted the published value alone lent 105,400 where the real price allows 97,199\. The collateral, worth 120,000, still covers it\. The cost:/);
});

it("goes on lending in a small fall", () => {
  const { price, rest } = told(1.06);
  expect(price[2]).toBe("1.0790 Held 0.50% below the published value.");
  expect(rest[2]).toMatch(/Refused\. Its limit is 104,873, nearly as much\. Honest loan of 103,0\d\d: paid\.$/);
});

it("admits that a small error gets through", () => {
  const { tones, after } = told(1.086);
  expect(tones).toEqual(["plainly", "good", "plainly"]);
  expect(after).toBe("A small error gets through. The loan stays below what the collateral is worth.");
});

it("does not call the value of the copy before a held price", () => {
  // As testnet answered on 23 December 2026.
  const cells = answerCells(made(10, { value: { price: "108448939884188", timestamp: "1798006200" }, both_pool: { price: "108448864747375", paid: "0", refusal: 1205 } }), true, cash, board);
  expect(plain(cells.price[2])).toBe("1.0845 The published value is lower.");
});

it("names the limit when a slightly high price is refused", () => {
  const { tones, price, after } = told(1.1);
  expect(tones).toEqual(["plainly", "good", "good"]);
  expect(price[2]).toBe("1.0898 Held 0.50% above the published value.");
  expect(after).toBe("The comparing pool refused 106,919 but would lend 105,927, nearly as much. At a price this close to the real one it goes on lending.");
});

it("says that the refusal at a price near the real one is a matter of a few dollars", () => {
  const { rest, after } = told(1.09);
  expect(rest[2]).toMatch(/Refused\. Its limit is 105,927, nearly as much\. Honest loan of 105,264: paid\.$/);
  expect(after).toMatch(/^The comparing pool refused 105,947 but would lend 105,927, nearly as much\./);
  // At the edge of the rule the two amounts speak for themselves.
  expect(told(1.14).after).toMatch(/refused 110,8\d\d but would lend 105,4\d\d, nearly as much\. At a price this close to the real one it goes on lending\.$/);
  // Not at a price far away, and not without a price.
  expect(told(10).rest[2]).not.toMatch(/nearly/);
  expect(told(0.5).after).not.toMatch(/nearly/);
});

it("shows a recorded try in short with its own price", () => {
  const cells = (price: number) => { const { happened, tones, cells } = recordedCells(made(price)); return { happened: plain(happened), tones, cells: cells.map(plain) }; };
  expect(cells(10)).toEqual({
    happened: "Earlier try, recorded 22 Dec 2026: a false market price, 10.00 One transaction, all three pools: abab…abab", tones: ["bad", "good", "good"],
    cells: ["Paid out 971,990 Price used: 10.00. The collateral is worth 129,957.", "Refused Price used: 1.0844.", "Refused Price used: 1.0844. Honest loan of 105,264: paid."],
  });
  expect(cells(0.5)).toMatchObject({ tones: ["good", "bad", "good"], cells: ["Refused Price used: 0.50.", "Paid out 105,400 Price used: 1.0844. The collateral is worth 60,000.", "Refused No price. Honest loan of 48,600: paused."] });
});

afterEach(() => void vi.useRealTimers());
it("ignores presses for exactly as long as the button looks like it", () => {
  vi.useFakeTimers();
  const button = { off: false, setAttribute() { this.off = true; }, removeAttribute() { this.off = false; } };
  const calm = quiet(() => [button as unknown as Element]);
  expect([calm.pressed(), button.off]).toEqual([false, false]);
  calm.start();
  vi.advanceTimersByTime(1_000);
  // Each press starts the time again.
  expect([calm.pressed(), button.off]).toEqual([true, true]);
  vi.advanceTimersByTime(1_499);
  // A button that was drawn meanwhile learns that it rests.
  button.off = false;
  calm.show();
  expect(button.off).toBe(true);
  vi.advanceTimersByTime(1);
  expect([calm.pressed(), button.off]).toEqual([false, false]);
});

it("follows the answer and not the expectation", () => {
  const paid = { price: String(10n * unit), paid: String(950_000n * token), refusal: null };
  expect(lesson(made(10, { both_pool: paid }).outcome, board)).toMatch(/The comparing pool paid too much as well\. Its lenders would lose 820,043 dUSD/);
  const other = made(10, { value_pool: { price: String(108437500000000n), paid: "0", refusal: 1207 } });
  expect(plain(answerCells(other, true, cash, board).rest[1])).toMatch(/Refused\. Blend's error 1207\./);
  const stale = made(10, { both_pool: { price: null, paid: "0", refusal: 0 }, both_guard: { state: ["Halt"], reasons: 2 | 16384 } });
  expect(plain(answerCells(stale, true, cash, board).price[2])).toBe("none Halt No price source is fresh.");
});

it("says where the price stops in a small fall, and does not say that it follows the market", () => {
  expect(afterFall.rule({ ...board, nearBps: 50, haltBps: 300 })).toBe("If the market falls up to 3% below the published value, the comparing pool's price stops at 0.5% below it. If it falls further, there is no price until it recovers or the fall has lasted 2 hours.");
});

it("blames a fall only when a fall is the reason", () => {
  const none = { price: null, paid: "0", refusal: 0 }, halt = (reasons: number, price = 10) => made(price, { both_pool: none, both_guard: { state: ["Halt"], reasons: reasons | 0x4000 } }).outcome;
  const bit = { NO_SOURCES: 0x2, NAV_STALE: 0x8, ADMIN_HALT: 0x2000 };
  const copy = /A price was too old for the comparing pool\. New loans start again there with the next copy\.$/;
  expect(halt(bit.NAV_STALE).guards.both.reasons).toEqual(["NAV_STALE", "FALLBACK_PRICE"]);
  for (const o of [halt(bit.NAV_STALE), halt(bit.NAV_STALE, 0.5), halt(bit.NO_SOURCES)]) {
    expect(lesson(o, board)).toMatch(copy);
    expect(lesson(o, board)).not.toMatch(/The cost:/);
  }
  expect(lesson(halt(bit.ADMIN_HALT), { ...board, price: null })).not.toMatch(/The cost:|next copy/);
  // A lifted market after a fall that is remembered: the guard has a price, the pool still waits.
  expect(lesson(made(10, { both_pool: none, both_guard: { state: ["Caution"], reasons: 0 } }).outcome, { ...board, price: null })).toMatch(/The cost: new loans and liquidations pause/);
  expect(lesson(made(0.5).outcome, board)).toMatch(/The cost:/);
});

const flag = { market: 0x2, deviation: 0x20, value: 0x8, admin: 0x2000, held: 0x4000 };
const fallCell = "The market fell suddenly. No price until it recovers or the fall has lasted 2 hours.", earlierCell = "The pool still remembers a fall.";
const pause = /The cost: new loans and liquidations pause there until the market recovers or the fall has lasted 2 hours, honest ones too\.$/;
const nextCopy = /A price was too old for the comparing pool\. New loans start again there with the next copy\.$/, steady = /The cost: new loans and liquidations pause there until the prices since a fall are steady again, honest ones too\.$/;
// Every cause as the guard reports it, with both ages of our copy: the age now says nothing about a try.
it.each(([
  ["fall", 0.5, "Halt", flag.deviation | flag.held, fallCell, pause],
  ["fall", 1, "Halt", flag.deviation | flag.held, fallCell, pause],
  ["copy", 10, "Halt", flag.value | flag.held, "The issuer's NAV is older than its age limit.", nextCopy],
  ["copy", 10, "Halt", flag.value | flag.deviation | flag.held, "The issuer's NAV is older than its age limit.", nextCopy],
  ["copy", 0.5, "Halt", flag.value | flag.deviation | flag.held, "The issuer's NAV is older than its age limit.", nextCopy],
  ["copy", 10, "Halt", flag.market | flag.held, "No price source is fresh.", nextCopy],
  ["other", 10, "Halt", flag.admin | flag.held, "The guard's admin halted this asset.", /129,957\.$/],
  ["other", 10, "Halt", flag.admin | flag.deviation | flag.held, "The guard's admin halted this asset.", /129,957\.$/],
  ["earlier", 1.09, "Normal", 0, earlierCell, steady],
  ["earlier", 1.06, "Caution", flag.deviation, earlierCell, steady],
  // A market above the value alone leaves the pool its price.
  ["earlier", 10, "Halt", flag.deviation | flag.held, earlierCell, steady],
] as const).flatMap(row => ([null, "market"] as const).map(stale => [...row, stale] as const)))("gives one cause: %s at %s, %s %i", (cause, price, state, reasons, cell, last, stale) => {
  const found = made(price, { both_pool: { price: null, paid: "0", refusal: 0 }, both_guard: { state: [state], reasons } }), { both } = found.outcome.guards;
  const cells = answerCells(found, true, cash, { ...board, stale, price: stale ? null : board.market.price });
  expect(causeOf(null, both, found.outcome.story === "fall")).toBe(cause);
  expect(plain(cells.price[2])).toBe(`none Halt ${cell}`);
  expect(plain(cells.after)).toMatch(last);
  expect(plain(cells.after).match(/The cost:|too old/g) ?? []).toHaveLength(cause === "other" ? 0 : 1);
});

it("says that what is left counts during the try", () => {
  expect(answerCells(made(10), true, cash, board).rest[0]).toContain("1,028,010 left during the try.");
});

it("tells what each pool holds and not what one of them holds", () => {
  expect(depth(cash)).toBe("2,000,000 dUSD each");
  expect(depth({ ...cash, both: 1_999_900n * token })).toBe("about 2,000,000 dUSD each");
  expect(depth({ ...cash, both: 1_900_000n * token })).toBe("with 2,000,000, 2,000,000, 1,900,000 dUSD");
});

it("counts a mainnet price for as long as the contracts do", () => {
  expect([tooOld(3 * 3600, 345_600), tooOld(5 * 86_400, 345_600), tooOld(1_801, 1_800), tooOld(1e9)]).toEqual([false, true, true, false]);
});

it("labels a recorded try and draws no lesson from it", () => {
  const cells = answerCells(made(10), false, cash, board);
  expect([plain(cells.happened).slice(0, 13), cells.after]).toEqual(["Recorded try:", ""]);
});

it("shows no amounts of a pool that it could not read", () => {
  expect(answerCells(made(10), true, null, null).rest.map(plain)[0]).toBe("Paid out 971,990.");
});

it("shows only what was asked while it waits", () => {
  const { reads, rest, price } = waitingCells({ story: "fall", price: at(0.5), late: false, board, cash });
  expect(reads.map(plain)[2]).toBe("Market price real 0.50 Published value old 1.0844");
  expect(rest.map(plain)[0]).toBe("2,000,000 → ? Waiting for the answer.");
  expect(price.map(plain)).toEqual(["…", "…", "…"]);
});

it("speaks the three answers", () => {
  expect(spoken(made(10).outcome)).toBe("Market price only: paid 971,990 dUSD. Published value only: refused. Compares both: refused.");
});

it("writes numbers that fit and never round a loss away", () => {
  expect([10n * unit, unit * 1086n / 1000n, 1n, 99_912_345_678_901_234n, 1000n * unit, unit / 2n].map(typedPrice)).toEqual(["10.00", "1.086", "<0.0001", "999.1235", "1000.00", "0.50"]);
  expect(four(108297600000000n)).toBe("1.0830");
  expect([0.0013, 0.041, 8.22].map(percent)).toEqual(["0.13%", "4.1%", "822%"]);
  expect([7_200, 3600, 1800, 5400, 345_600].map(long)).toEqual(["2 hours", "1 hour", "30 minutes", "1.5 hours", "4 days"]);
});

it("takes the lending share from the record while testnet is silent", () => {
  expect(basisOf(made(10).outcome)).toEqual({ market: 108297600000000n, value: 108437500000000n, price: 108297600000000n, share: 0.81 });
});

it("says what the safety costs and what still fools it, with the contract's waiting time", () => {
  expect(afterFall.cost(board)).toBe("After a sudden fall there are no new loans and no liquidations until the market has recovered, or the fall has lasted 2 hours and the price is steady. Lenders carry that risk. The same happens while our copies are too old. A false low price held that long can liquidate a borrower.");
  expect(afterFall.stillFools(board)).toMatch(/^What can still fool it: both prices false together, a false market price after a real fall that nobody recorded, or a false low price held for 2 hours\. <a href="[^"]+README\.md#lending-at-the-lower-price"/);
  expect(afterFall.settling({ ...board, windowSecs: 3000, dropBps: 1000 })).toMatch(/prices of the last 50 minutes are within 10% of each other/);
});
