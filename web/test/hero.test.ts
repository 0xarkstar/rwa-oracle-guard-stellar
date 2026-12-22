import { expect, it } from "vitest";
import { isBlendReplay } from "../src/data/blendReplay";
import { chainEvents } from "../src/data/chainEvents";
import { replays, type Replay, type Step } from "../src/data/replay";
import { draw, scale } from "../src/ui/chart";
import { face, stepIndex } from "../src/ui/hero";
import { hms } from "../src/ui/html";
import { pumpHero } from "../src/ui/pump";
import { renderRun, runCopy, shownRuns, tells, type RunCopy } from "../src/ui/runs";

const hero = pumpHero(replays.find(r => r.scenario === "thin-pump")!);
const { steps, chart, cards } = hero;

it("has twelve steps in time order, each with its transaction", () => {
  expect(steps).toHaveLength(12);
  expect(steps.map(s => s.ts)).toEqual(steps.map(s => s.ts).toSorted((a, b) => a - b));
  expect(steps.map(s => s.tx.slice(0, 8))).toEqual([
    "52861985", "f2ebe4a1", "1c421526", "cd86a4c2", "d51888da", "b583be12", "b8c801ec", "166e6010", "bf82ab1c", "1eb78ba8", "0fce2105", "4e25cde5"]);
  expect(steps.flatMap(s => s.also?.tx.slice(0, 8) ?? [])).toEqual(["117e95ee", "7c20ff7e", "dfe27909"]);
});

it("tells the amounts as they are", () => {
  const end = steps.at(-1)!.ts;
  expect(cards.map(c => face(c, end).flow)).toEqual(["5 → 6", "5 → held", "10 → 15"]);
  expect(steps[9].why).toBe("5 staked, plus the 1 tUSDC from the NO side.");
  expect(JSON.stringify(hero)).not.toMatch(/profit/i);
  // The series sold 10 calls with a cap each, which is where the 1 tUSDC comes from.
  expect(steps[10].why).toMatch(/10 calls, each capped at 0\.1/);
});

it("says that two of our accounts made the price", () => {
  expect(steps[1].why).toMatch(/In one transaction our market maker raised its offers to 1\.20 and our trader bought/);
  expect(runCopy[0].title).toMatch(/Two accounts/);
  expect(JSON.stringify([hero, runCopy])).not.toMatch(/one small (trade|order)/i);
});

it("shows no price from the guard while it is in HALT", () => {
  for (const { ts } of steps.slice(3)) expect(face(cards[1], ts).reads).toBe("no price");
  expect(face(cards[1], steps[2].ts).reads).toBe("1.00");
  for (const w of [350, 600, 770]) {
    const geo = scale(chart, w, 180), svg = draw(geo, chart, steps[4].ts, geo.x(steps[4].ts));
    expect(svg).toMatch(/>Last good<\/text>/);
    expect(svg).toMatch(/gives no price/);
    expect(svg).not.toMatch(/>Guard<\/text>|holds/);
  }
});

it("takes the halt from its own run", () => {
  expect(chart.haltTs).toBe(1797721226);
});

it("opens a whole step for any ?step", () => {
  expect(["1", "1.5", "12", "99", "0", "-5", "abc", "", "Infinity"].map(t => stepIndex(t, 12))).toEqual([0, 0, 11, 11, 0, 0, 11, 11, 11]);
  expect(stepIndex(null, 12)).toBe(11);
});

it("never shows a later moment in an earlier step", () => {
  expect(face(cards[0], steps[7].ts)).toMatchObject({ flow: "5 → ?", className: "" });
  expect(face(cards[1], steps[2].ts)).toMatchObject({ state: "Normal", flow: "5 → ?" });
  const geo = scale(chart, 770, 180);
  const first = draw(geo, chart, steps[0].ts, geo.x(steps[0].ts));
  expect(first).not.toMatch(/halts|1\.20<\/text>.*Market feed|settles|paid/);
  // A still of the first step has a point and a short line at the current price.
  expect(first).toMatch(/Feed and guard/);
  expect(first).toMatch(/<circle/);
});

it("marks every step of the watcher and of the unguarded side on a wide chart", () => {
  const end = steps.at(-1)!.ts, geo = scale(chart, 770, 180), svg = draw(geo, chart, end, geo.x(end));
  for (const label of ["0.12 tUSDC trade", "Guard halts 23:00:26", "commit", "reveal", "settles YES", "liquidated", "6 tUSDC paid out", "calls pay 1 tUSDC", "watcher credited"]) {
    expect(svg).toContain(`>${label}</text>`);
  }
});

it("draws no negative size at any width", () => {
  for (let w = 200; w < 900; w += 7) {
    const geo = scale(chart, w, 144);
    for (const { ts } of steps) expect(draw(geo, chart, ts, geo.x(ts))).not.toMatch(/(width|height|r)="-|NaN|Infinity/);
  }
});

it("links the stale NAV run's recovery to the vote that brought it", () => {
  const copy = runCopy.find(c => c.id === "stale-nav")!, [name] = copy.keys.at(-1)!;
  expect(replays.find(r => r.scenario === "stale-nav")!.steps.find(s => s.name === name)!.tx).toMatch(/^75b55d54/);
});

it("names only steps that the records have", () => {
  for (const { copy: { id, keys }, replay } of shownRuns) {
    expect(keys.filter(([name]) => !replay.steps.some(s => s.name === name && s.tx)), id).toEqual([]);
  }
});

it("tells every record with exactly one copy, and shows the newest record of each", () => {
  for (const replay of replays) expect(runCopy.filter(c => tells(c, replay)), replay.path).toHaveLength(1);
  expect(shownRuns.map(s => s.copy.id)).toEqual(runCopy.map(c => c.id));
  for (const { copy, replay } of shownRuns) {
    expect(replay.startedAt).toBe(Math.max(...replays.filter(r => tells(copy, r)).map(r => r.startedAt)));
  }
  for (const key of ["id", "name"] as const) expect(new Set(runCopy.map(c => c[key])).size).toBe(runCopy.length);
});

it("lists both Blend runs, the attacker's own first", () => {
  expect(shownRuns[0].copy.id).toBe("thin-pump");
  const blend = shownRuns.filter(s => isBlendReplay(s.replay));
  expect(blend.map(s => [s.copy.id, s.copy.name])).toEqual([
    ["blend-pool", "Blend pool"], ["blend-pool-maker-assisted", "Blend pool, maker-assisted"]]);
  expect(blend[0].replay.startedAt).toBeGreaterThan(blend[1].replay.startedAt);
  const [own, assisted] = blend.map(({ copy, replay }) => page(copy, replay));
  expect(own).toMatch(/only the attacker's two accounts/i);
  expect(own).not.toMatch(/market maker raised/);
  expect(assisted).toMatch(/our market maker raised its offers to <span class="num">10\.00/);
});

const page = (copy: RunCopy, replay: Replay) => {
  const root = {} as HTMLElement;
  renderRun(root, copy, replay);
  return root.innerHTML;
};

it("takes the halt and the challenge of a Blend run from its own record, before any challenge", () => {
  for (const { copy, replay } of shownRuns.filter(s => isBlendReplay(s.replay))) {
    const panel = (steps: Step[]) => page(copy, { ...replay, steps }).split('<div class="box">')[2].split("</div>")[0];
    const { steps, record, outcome: { challenges: [challenge] } } = replay;
    const event = chainEvents.find(e => e.event === "state_changed" && e.state === "Halt" && record.transactions.some(t => t.hash === e.tx))!;
    expect(panel(steps)).toContain(`${hms(event.ts)} UTC`);
    expect(panel(steps)).toMatch(/sources disagree/);
    expect(panel(steps)).not.toMatch(/challenge/i);
    expect(page(copy, replay)).toContain(`${challenge.bond} → ${Number(challenge.bond) + Number(challenge.reward)} <small>tUSDC`);
    // Another record can post a report that changes nothing first, or halt in a refresh.
    const at = steps.findIndex(s => s.tx === event.tx);
    expect(panel(steps.toSpliced(at, 0, { ...steps[at], ts: event.ts - 5, guard: null }))).toContain(`${hms(event.ts)} UTC`);
    const refreshed = panel(steps.with(at, { ...steps[at], guard: null }));
    expect(refreshed).toContain(hms(steps.find((s, i) => i > at && s.guard?.state === "Halt")!.ts));
    expect(refreshed).not.toMatch(/challenge/i);
  }
});
