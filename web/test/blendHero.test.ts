import { expect, it } from "vitest";
import { isBlendReplay } from "../src/data/blendReplay";
import { blendHero } from "../src/ui/blend";
import { draw, scale } from "../src/ui/chart";
import { face } from "../src/ui/hero";
import { shownRuns } from "../src/ui/runs";

// The three-pool run comes before it once its record is there.
const own = shownRuns.filter(s => s.copy.id !== "blend-nav");
const { copy, replay } = own[0];
if (!isBlendReplay(replay)) throw new Error("The first run is not a Blend run");
const hero = blendHero(replay), { steps, chart, cards } = hero;
const end = steps.at(-1)!.ts, picture = (ts: number, w = 770) => {
  const geo = scale(chart, w, 180);
  return draw(geo, chart, ts, geo.x(ts));
};

it("opens the page, with the thin-market run second", () => {
  expect(own.map(s => s.copy.id).slice(0, 2)).toEqual(["blend-pool", "thin-pump"]);
  expect(copy.sub).toMatch(/our own instance of Blend's published, unmodified code/i);
  expect(copy.sub).toMatch(/0\.90/);
  expect(copy.sub).toMatch(/our accounts play attacker, lender and market maker/i);
});

it("tells the run in twelve steps, each with its transaction", () => {
  expect(steps.map(s => s.tx.slice(0, 8))).toEqual(["4d0a6d1c", "c5c45188", "4e785662", "88c53234", "16b6035a", "e636a65a",
    "d7052f28", "0fde1656", "1bbded13", "db153d6d", "7fa60a60", "874b86ac"]);
  expect(steps.map(s => s.ts)).toEqual(steps.map(s => s.ts).toSorted((a, b) => a - b));
  expect(steps.flatMap(s => s.also?.tx.slice(0, 8) ?? [])).toEqual(["4287eac2", "b6fb81d3", "36891ec7"]);
});

it("ends in the lender's terms", () => {
  expect(cards.map(c => face(c, end).flow)).toEqual(["100 → 5", "100 → 100", "5"]);
  expect(face(cards[1], end).rows.Loan).toMatchObject({ text: "failed on chain", tx: steps[7].tx });
  expect(face(cards[2], end).rows.Loan.tx).toBe(steps[11].tx);
  // The feed is back at 1.00 by then, so the card itself has to say at which price the pool lent.
  expect(face(cards[0], end).says).toMatch(/as if 1\stUSTRY were worth 10\.00\sUSD, not 1\.00/);
  // 95 CETES left the pool. The loss is smaller, 78.33 CETES, because the collateral stays.
  expect(copy.title).toMatch(/One pool paid out 95 of 100 CETES on a false price\. The guarded pool, none\./);
  expect(JSON.stringify([copy, hero])).not.toMatch(/lost/);
  expect(JSON.stringify([copy, hero])).not.toMatch(/Blend's pool/);
});

it("states the attacker's gain and capital once, from the record", () => {
  const text = JSON.stringify([copy, hero]);
  expect(face(cards[0], end).rows).toMatchObject({ "Gain before fees": { text: "4.56 USD" }, "Attack needs": { text: "10.14 tUSDC" } });
  expect(text.match(/4\.56/g)).toHaveLength(1);
  expect(text.match(/10\.14/g)).toHaveLength(1);
});

it("never leaves open whether the loan or the challenge was refused or upheld", () => {
  const names = shownRuns.flatMap(r => [...r.copy.keys.map(k => k[1]), ...(r.hero ? [...r.hero.steps.map(s => s.title), ...("marks" in r.hero.chart ? r.hero.chart.marks.map(m => m.label) : [])] : [])]);
  for (const name of names) {
    expect(name).not.toMatch(/^(accepted|refused|committed|revealed|commit|reveal|challenge)\b(?! (filed|upheld))/i);
    if (/accept|refuse|upheld/i.test(name)) expect(name).toMatch(/loan|challenge|liquidat|report/i);
  }
  expect(JSON.stringify(hero)).not.toMatch(/lock the pool/);
});

it("says who traded and what the market maker did", () => {
  expect(steps[2].why).toMatch(/first account offers it, its second buys it/);
  expect(steps[8].why).toMatch(/no new offer for 6 min 40 s/);
  expect(replay.outcome.summary).toMatch(/bought the maker's standing offers, and the maker posted no new ones for 6 min 40 s/);
});

it("serves no price from the halt to the recovery, at the transactions of the guard's events", () => {
  expect([chart.haltTs, chart.normalTs]).toEqual([steps[4].ts, steps[10].ts]);
  for (const { ts } of steps.slice(4, 10)) expect(face(cards[1], ts)).toMatchObject({ state: "Halt", reads: "no price" });
  expect(face(cards[1], end)).toMatchObject({ state: "Normal", reads: "1.00" });
  expect(picture(steps[7].ts)).toMatch(/>Last good<\/text>/);
  expect(picture(steps[7].ts)).toMatch(/>10\.00<\/text>.*Market feed|Market feed<\/text>/);
  expect(picture(end)).toMatch(/>Feed and guard<\/text>/);
  expect(picture(end)).not.toMatch(/Last good/);
});

it("keeps the NAV band readable beside a price of 10", () => {
  for (const [w, h] of [[330, 144], [770, 180]]) {
    const { y } = scale(chart, w, h);
    expect(y(chart.band[0]) - y(chart.band[1])).toBeGreaterThan(20);
    expect(y(10)).toBeLessThan(y(chart.band[1]) - 20);
  }
});

it("labels every mark at the end and never draws a later one", () => {
  for (const { label } of chart.marks.filter(m => m.label)) expect(picture(end)).toContain(`>${label}</text>`);
  expect(picture(steps[0].ts)).not.toMatch(/halts|HALT|lent|refused|Market feed|normal again/);
  for (let w = 200; w < 900; w += 7) for (const { ts } of steps) expect(picture(ts, w)).not.toMatch(/(width|height|r)="-|NaN|Infinity/);
});
