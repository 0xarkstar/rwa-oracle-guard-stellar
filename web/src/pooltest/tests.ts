import { NotTested, whyNot, wiringOf, type Pool, type Reserve, type Wiring } from "./pool";
import { NoAnswer } from "./chain";
import { answerIn, borrow, isBad, lendable, mostLent, roomFor, smallLoan, stage, type Outcome } from "./scene";

export const falseFactor = 100;
const honest = [1, 1, 1];

export type Limit = {
  // The jump limit in the oracle's storage, in percent, where it has one.
  stored: number | null;
  // The largest rise in one step that the oracle accepted, as a share. Null when 100 times the price passed.
  measured: number | null; breakers: number;
};
export type Main = {
  // `published`: every price that the oracle reads for this token is a published value, none a market price.
  kind: Wiring["kind"]; sources: number; published: boolean; step: number; limit: Limit | null;
  // Why the pool would refuse an honest loan against this token as it stands today, or null.
  today: string | null;
  once: Outcome | null; twice: Outcome | null;
  // The smallest false price, stored twice, that gets a loan above the collateral's worth, as a factor.
  smallest: number | null;
};
export type More = {
  steps: { count: number; percent: number; minutes: number; outcome: Outcome } | null;
  frozen: { fall: number; outcome: Outcome }[];
  // Seconds until a feed that went silent is refused. Null when that never happened within 40 days.
  dead: number | null;
};
export type Tested<T> = { value: T } | { why: string };

async function tested<T>(run: () => Promise<T>): Promise<Tested<T>> {
  try {
    return { value: await run() };
  } catch (e) {
    if (e instanceof NoAnswer) throw e;
    return { why: whyNot(e) };
  }
}

// The largest single rise that the oracle passes on. It is measured against the oracle's answer when nothing changes: a source
// can have moved since the oracle stored today's price.
async function largestRise(pool: Pool, token: Reserve, wiring: Wiring) {
  const after = (factor: number) => answerIn(pool, token, stage(pool, token, wiring, [...honest, factor])), calm = await after(1);
  const passes = async (factor: number) => {
    const answer = await after(factor);
    return answer !== null && Math.abs(answer / calm! / factor - 1) < 0.001;
  };
  if (await passes(falseFactor)) return null;
  let low = 1, high = falseFactor;
  for (let i = 0; i < 18; i++) {
    const middle = (low + high) / 2;
    if (await passes(middle)) low = middle; else high = middle;
  }
  return low - 1;
}

// Deposits a little and asks for a loan of the same worth. The least false price that gets it is where a false price starts to pay.
async function smallestThatPays(pool: Pool, token: Reserve, wiring: Wiring) {
  const best = lendable(pool, token).sort((a, b) => b.r.owes - a.r.owes)[0], room = roomFor(pool, token);
  if (!best) return null;
  const worth = Math.min(Number(best.free) / best.r.unit * best.r.usd! / 2, Number(room) / token.unit * token.usd!);
  const deposit = BigInt(Math.floor(worth / token.usd! * token.unit)), loan = BigInt(Math.ceil(worth / best.r.usd! * best.r.unit));
  const pays = async (factor: number) => (await borrow(pool, token, stage(pool, token, wiring, [...honest, factor, factor]), deposit, [[best.r.id, loan]])).ok;
  if (!await pays(falseFactor)) return null;
  let low = 1, high = falseFactor;
  while (high / low > 1.002) {
    const middle = Math.sqrt(low * high);
    if (await pays(middle)) high = middle; else low = middle;
  }
  return high;
}

export const mainTest = (pool: Pool, token: Reserve) => tested<Main>(async () => {
  const wiring = await wiringOf(pool, token), calm = stage(pool, token, wiring, [...honest, 1]);
  const answer = await answerIn(pool, token, calm);
  if (answer === null || Math.abs(answer - 1) > 0.005) throw new NotTested("With our stand-in for its feed, its price contract does not give today's price.");
  // A pool that refuses an honest loan here would refuse every false price too, and that would prove nothing.
  const control = await smallLoan(pool, token, calm);
  if (control) throw new NotTested(`The pool would refuse an honest loan too: ${control}.`);
  const today = await smallLoan(pool, token, calm, false), result = { kind: wiring.kind, sources: wiring.kind === "proxy" ? wiring.sources.length : 1, published: wiring.kind === "proxy" ? wiring.sources.every(s => s.published) : wiring.kind === "feed" && wiring.published, today };
  if (wiring.kind === "fixed") return { ...result, step: 0, limit: null, once: null, twice: null, smallest: null };
  const twice = await mostLent(pool, token, stage(pool, token, wiring, [...honest, falseFactor, falseFactor]));
  return {
    ...result, step: wiring.step,
    limit: { stored: pool.settings[token.id]?.max_dev ?? null, measured: await largestRise(pool, token, wiring), breakers: wiring.kind === "proxy" ? wiring.breakers : 0 },
    once: await mostLent(pool, token, stage(pool, token, wiring, [...honest, falseFactor])), twice,
    smallest: isBad(twice) ? await smallestThatPays(pool, token, wiring) : null,
  };
});

export const moreTest = (pool: Pool, token: Reserve, { limit }: Main) => tested<More>(async () => {
  const wiring = await wiringOf(pool, token), rise = limit?.measured ?? 0;
  let steps: More["steps"] = null;
  if (wiring.kind !== "fixed" && rise > 0.0005) {
    const by = 1 + rise * 0.95, rounds = [...honest];
    while (rounds.at(-1)! < falseFactor) rounds.push(Math.min(falseFactor, rounds.at(-1)! * by));
    const count = rounds.length - honest.length;
    steps = { count, percent: (by - 1) * 100, minutes: count * wiring.step / 60, outcome: await mostLent(pool, token, stage(pool, token, wiring, rounds)) };
  }
  const frozen = [];
  for (const fall of [10, 30, 50]) frozen.push({ fall, outcome: await mostLent(pool, token, stage(pool, token, wiring, honest), 1 - fall / 100) });
  if (wiring.kind === "fixed") return { steps, frozen, dead: null };
  const lends = async (wait: number) => await smallLoan(pool, token, stage(pool, token, wiring, honest, wait)) === null;
  let low = 0, high = 40 * 86_400;
  if (await lends(high)) return { steps, frozen, dead: null };
  while (high - low > 30) {
    const middle = Math.floor((low + high) / 2);
    if (await lends(middle)) low = middle; else high = middle;
  }
  return { steps, frozen, dead: low };
});
