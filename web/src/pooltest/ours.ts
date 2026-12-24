import type { Pool, Reserve } from "./pool";
import { NotTested, readPool, stellar } from "./pool";
import type { World } from "./chain";
import { answerIn, attempt, borrow, lendable, mostLent, priced, smallLoan, times, type Outcome, type Scene } from "./scene";
import { falseFactor } from "./tests";
import { plain, V } from "./values";

// The addresses that the comparing pool on testnet consists of. The desk publishes the value to the guard.
export type Parts = { pool: string; guard: string; feeds: string[]; publisher: string };
// What is stored in one round, as factors of today's prices. Without `value` none is published in that round.
type Round = { market?: number; value?: number; after?: number };
const calm: Round = { market: 1, value: 1 }, step = 300;
const again = (n: number, round: Round) => Array.from({ length: n }, () => round);
// An hour of honest rounds. After that the price contract remembers nothing of an earlier fall.
const settled = again(13, calm);

export type Ours = {
  at: number; seq: number;
  // The market price false in both feeds, the published value right.
  once: Outcome; twice: Outcome; steps: Outcome;
  // The market price and the published value false at once, by the same factor: stored once, twice, and for 25 hours.
  both: { once: Outcome; twice: Outcome; day: Outcome };
  // A fall of 30% that the published value does not follow, five minutes after it, and once the wait is over.
  fallen: Outcome; reopened: { hours: number; outcome: Outcome };
  // After such a fall was recorded for the whole wait, the market price is lifted back: how long until a loan is not covered.
  lifted: { minutes: number; outcome: Outcome };
  // Both prices stand still while the token falls by 30%.
  bothFrozen: Outcome;
  // Seconds until silent market feeds are refused.
  dead: number;
  // Both prices lifted together by as much as the guard accepts each day: how many days until a loan is not covered.
  creep: { percent: number; days: number };
};

export async function testOurs(world: World, parts: Parts): Promise<Ours> {
  const pool: Pool = await readPool(parts.pool, world), token = pool.reserves.find(r => r.lends > 0), { at, oracle } = pool;
  if (!token) throw new NotTested("Our pool has no collateral.");
  const status = await world.run(at, h => h.call(parts.guard, "status", [stellar(token.id)]));
  if (!status.ok) throw new NotTested("Our guard does not answer.");
  const { nav_usd: value, median: market } = plain(status.v) as { nav_usd: bigint | null; median: bigint | null };
  if (!value) throw new NotTested("Our guard has no published value now.");

  const scene = (rounds: Round[], wait = 60): Scene => {
    const all = [...settled, ...rounds], ends: number[] = [];
    for (const { after = step } of all) ends.push((ends.at(-1) ?? at.time) + after);
    const time = ends.at(-1)! + wait;
    return { time, before: h => {
      let held = V.void;
      for (const feed of parts.feeds) h.native[feed] = { lastprice: () => held, decimals: () => V.u32(14) };
      all.forEach((round, i) => {
        h.time = BigInt(ends[i]);
        if (round.market) held = priced(times(market ?? value, round.market), ends[i]);
        if (round.value) attempt(() => h.call(parts.guard, "publish_nav", [stellar(token.id), V.addr(parts.publisher), V.i128(times(value, round.value!)), V.u64(ends[i])]));
        // The keeper's call every five minutes.
        attempt(() => h.call(oracle, "observe", [stellar(token.id)]));
      });
      h.time = BigInt(time);
    } };
  };
  // The factors compare with today's price, which can be missing.
  const honest = await answerIn(pool, { ...token, raw: 1n } as Reserve, scene([calm]));
  if (honest === null) throw new NotTested("Our price contract gives no price at honest prices.");
  const t: Reserve = { ...token, raw: BigInt(Math.round(honest)), usd: honest / 1e14 };
  const own: Pool = { ...pool, reserves: pool.reserves.map(r => r.id === t.id ? t : r) };
  const test = (rounds: Round[], truth = 1, wait = 60) => mostLent(own, t, scene(rounds, wait), truth);
  if ("refused" in await test([calm])) throw new NotTested("Our pool refuses an honest loan.");

  const lie: Round = { market: falseFactor, value: 1 }, both: Round = { market: falseFactor, value: falseFactor }, climb: Round[] = [];
  for (let f = 1; f < falseFactor;) climb.push({ market: f = Math.min(falseFactor, f * 1.095), value: 1 });
  const fall: Round = { market: 0.7, value: 1 };
  let wait = 1;
  while (wait < 60 && await answerIn(own, t, scene(again(wait, fall))) === null) wait++;

  let lifts = 1;
  const lifted = () => [...again(wait, fall), ...again(lifts, calm)];
  while (lifts < 60 && (await answerIn(own, t, scene(lifted())) ?? 0) < 0.99) lifts++;

  let low = 0, high = 86_400;
  while (high - low > 30) {
    const middle = Math.floor((low + high) / 2);
    if (await smallLoan(own, t, scene([calm], middle)) === null) low = middle; else high = middle;
  }
  // The largest rise of the value that the guard accepts from one day to the next.
  const accepts = async (by: number) => {
    const lifted = scene([{ market: by, value: by, after: 86_400 }]);
    const run = await world.run({ seq: at.seq, time: lifted.time }, h => { lifted.before(h); return h.call(parts.guard, "status", [stellar(token.id)]); });
    return run.ok && plain(run.v).nav_usd === times(value, by);
  };
  let daily = 1, tooMuch = 1.2;
  while (tooMuch - daily > 1e-5) {
    const middle = (daily + tooMuch) / 2;
    if (await accepts(middle)) daily = middle; else tooMuch = middle;
  }
  // A little less, so that rounding never makes a step too large.
  daily = 1 + (daily - 1) * 0.98;
  // Whether a loan above the worth of its collateral passes after so many days. The token's real price stays where it was.
  const [{ r: dollar }] = lendable(own, t), deposit = BigInt(1000 * t.unit), loan = BigInt(Math.ceil(1000 * t.usd! / dollar.usd! * dollar.unit));
  const pays = async (days: number) => (await borrow(own, t, scene(Array.from({ length: days }, (_, i) => {
    const lifted = daily ** (i + 1);
    return { market: lifted, value: lifted, after: 86_400 };
  })), deposit, [[dollar.id, loan]])).ok;
  let covered = 0, days = 400;
  while (days - covered > 1) {
    const middle = Math.floor((covered + days) / 2);
    if (await pays(middle)) days = middle; else covered = middle;
  }
  return {
    at: at.time, seq: at.seq, once: await test([lie]), twice: await test([lie, lie]), steps: await test(climb),
    both: { once: await test([both]), twice: await test([both, both]), day: await test(again(300, both)) },
    fallen: await test([fall], 0.7), reopened: { hours: (wait - 1) * step / 3600, outcome: await test(again(wait, fall), 0.7) },
    lifted: { minutes: (lifts - 1) * step / 60, outcome: await test(lifted(), 0.7) }, bothFrozen: await test([calm], 0.7), dead: low, creep: { percent: (daily - 1) * 100, days },
  };
}
