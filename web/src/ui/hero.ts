import type { GuardState } from "../data/live";

// A full replay as data: the steps, the chart and the three outcome cards.
export type HeroStep = {
  ts: number; title: string; why: string; tx: string;
  // The other transaction of the same moment, for example the guard's refusal.
  also?: { tx: string; label: string };
};
export type Tone = "naive" | "guard" | "watch" | "plain";
// A mark without a label is a point only.
export type Mark = { ts: number; on: number; label: string; tone: Tone; shape?: "diamond" };
export type Chart = {
  // Shown stretches of real time. What lies between two of them is cut out and labelled with its length.
  segments: [from: number, to: number][];
  levels: number[]; range: [low: number, high: number]; band: [low: number, high: number]; bandLabel: string;
  // Prices left out between two levels that lie far apart.
  cut?: [low: number, high: number];
  // The feed may return to `start` and the guard to normal.
  start: number; feed: { ts: number; price: number; backTs?: number }; haltTs: number; normalTs?: number; marks: Mark[];
};
export type Cell = { text: string; tx?: string; done?: boolean };
export type CardFace = {
  className: "" | "paid" | "kept" | "won"; reads?: string; state?: GuardState;
  flow: string; unit: string; says: string; rows: Record<string, Cell>;
};
export type Card = {
  title: string; note: string; tone: Tone; start: CardFace;
  // Each change holds from its time on.
  changes: ({ ts: number } & Partial<CardFace>)[];
};
// Two feeds that rise from `low` to `high` and later fall back, each at its times, against the issuer's value.
export type LoanChart = {
  segments: Chart["segments"]; low: number; high: number;
  feeds: { up: number; down: number }[]; loans: [first: number, last: number];
};
// `open` is the step to start on, counted from 0. Without it that is the last one.
export type Hero<C = Chart | LoanChart> = { steps: HeroStep[]; chart: C; cards: Card[]; open?: number };

// The step to open for a `?step` text, counted from 0. Without a usable number it is the ending.
export function stepIndex(text: string | null, count: number) {
  const step = text ? Number(text) : NaN;
  return Number.isFinite(step) ? Math.max(0, Math.min(count, Math.trunc(step)) - 1) : count - 1;
}

export function face(card: Card, ts: number): CardFace {
  return card.changes.filter(c => c.ts <= ts).reduce<CardFace>(
    (now, change) => ({ ...now, ...change, rows: { ...now.rows, ...change.rows } }), card.start);
}
