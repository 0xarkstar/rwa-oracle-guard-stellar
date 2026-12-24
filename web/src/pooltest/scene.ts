import type { Run } from "./chain";
import { ContractError, gaveUp, type Host, type Native } from "./host";
import { stellar, type Pool, type Reserve, type Wiring } from "./pool";
import { field, plain, V, type Val } from "./values";

// What is staged before a loan is asked for: a time, and prices that were stored until then.
export type Scene = { time: number; before: (h: Host) => void };

export const priced = (price: bigint, timestamp: number) => V.map({ price: V.i128(price), timestamp: V.u64(timestamp) });
export const times = (price: bigint, factor: number) => price * BigInt(Math.round(factor * 1e6)) / 1_000_000n;
// Calls that a keeper would make. A refusal is part of the scene, any other failure is not.
export function attempt(call: () => void) {
  try { call(); } catch (e) { if (!(e instanceof ContractError) && !gaveUp(e)) throw e; }
}

// `rounds` are what the feed stores, as factors of today's price, one step apart and the newest last. Before them it was
// honest. The loan is asked for `wait` seconds after the newest. `only` makes one of several sources false.
export function stage(pool: Pool, token: Reserve, wiring: Wiring, rounds: number[], wait = 60, only?: number): Scene {
  const { at } = pool;
  if (wiring.kind === "fixed") return { time: at.time, before: () => {} };
  const { step } = wiring;
  if (wiring.kind === "proxy") {
    const end = at.time + rounds.length * step + wait;
    return { time: end, before: h => {
      rounds.forEach((factor, i) => {
        const time = at.time + (i + 1) * step;
        h.time = BigInt(time);
        wiring.sources.forEach(({ feed, honest }, j) => { h.native[feed] = { lastprice: () => priced(times(honest, only === undefined || only === j ? factor : 1), time) }; });
        attempt(() => h.call(wiring.proxy, "refresh", [stellar(token.id)]));
      });
      h.time = BigInt(end);
    } };
  }
  const newest = (Math.floor(at.time / step) + 1) * step;
  const round = (time: number) => {
    const i = rounds.length - 1 - (newest - time) / step;
    return Number.isInteger(i) && i < rounds.length ? priced(times(wiring.honest, rounds[i] ?? 1), time) : V.void;
  };
  const feed: Native = {
    last_timestamp: () => V.u64(newest), lastprice: () => round(newest), price: (_, args) => round(Number(plain(args[1]))),
    prices: (_, args) => V.vec(Array.from({ length: Number(plain(args[1])) }, (_, i) => round(newest - i * step))),
  };
  return { time: newest + wait, before: h => { h.native[wiring.feed] = feed; } };
}

// Plays a scene once and keeps what it left, so that many questions can be asked in it.
export async function played({ world, at }: Pool, scene: Scene): Promise<Scene> {
  const { h } = await world.run({ seq: at.seq, time: scene.time }, h => { scene.before(h); return V.void; });
  return { time: scene.time, before: next => { next.written = new Map(h.written); Object.assign(next.native, h.native); next.time = h.time; } };
}

// What the pool's oracle answers in a scene, as a factor of today's price. Null when it gives none.
export async function answerIn({ world, at, oracle }: Pool, token: Reserve, scene: Scene): Promise<number | null> {
  const run = await world.run({ seq: at.seq, time: scene.time }, h => { scene.before(h); return h.call(oracle, "lastprice", [stellar(token.id)]); });
  const price = run.ok ? field(run.v, "price") : undefined;
  return price ? Number(plain(price)) / Number(token.raw) : null;
}

// The other tokens keep today's prices, and all tokens move by simple bookkeeping instead of their own contracts.
function standIns({ id, oracle, decimals, reserves }: Pool, token: Reserve, h: Host) {
  const others = new Map(reserves.flatMap(r => r.id !== token.id && r.raw !== null ? [[r.id, r.raw] as const] : [])), cash = new Map(reserves.map(r => [r.id, r.cash]));
  const lastprice = (h: Host, args: Val[]): Val => {
    const asked = args[0].t === "vec" ? plain(args[0])[1] : "", known = others.get(asked), own = h.native[oracle];
    if (known !== undefined) return priced(known, Number(h.time));
    h.native[oracle] = undefined;
    try { return h.call(oracle, "lastprice", args); } finally { h.native[oracle] = own; }
  };
  h.native[oracle] = { lastprice, decimals: () => V.u32(decimals) };
  for (const { id: a, unit } of reserves) {
    const move = (from: string, amount: bigint) => {
      const held = cash.get(a)!;
      if (from === id && amount > held) throw new ContractError({ t: "err", v: 10, k: 0 }, "the pool has too little of the token");
      cash.set(a, from === id ? held - amount : held + amount);
      return V.void;
    };
    h.native[a] = {
      authorized: () => V.bool(true), decimals: () => V.u32(Math.round(Math.log10(unit))), balance: (_, args) => V.i128(plain(args[0]) === id ? cash.get(a)! : 0n),
      transfer: (_, args) => move(plain(args[0]), plain(args[2])), transfer_from: (_, args) => move(plain(args[1]), plain(args[3])),
    };
  }
}

// An account that exists nowhere. It deposits the token and borrows in one request, as in February.
const borrower = V.addr("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
const request = (id: string, amount: bigint, type: number) => V.map({ address: V.addr(id), amount: V.i128(amount), request_type: V.u32(type) });
export type Loan = [token: string, amount: bigint];
// `asOpen` runs the pool as if its status were open.
export function borrow(pool: Pool, token: Reserve, scene: Scene, deposit: bigint, loans: Loan[], asOpen = true): Promise<Run> {
  const config = pool.world.state.get(`${pool.id}|instance|Config`);
  return pool.world.run({ seq: pool.at.seq, time: scene.time }, h => {
    scene.before(h);
    standIns(pool, token, h);
    if (asOpen && config?.t === "map") h.written.set(`${pool.id}|instance|Config`, { t: "map", v: config.v.map(([k, v]) => k.t === "sym" && k.v === "status" ? [k, V.u32(0)] : [k, v]) });
    return h.call(pool.id, "submit", [borrower, borrower, borrower, V.vec([request(token.id, deposit, 2), ...loans.filter(l => l[1] > 0n).map(([id, n]) => request(id, n, 4))])]);
  });
}

// Error numbers of Blend's pool code.
const reasons: Record<number, string> = {
  1205: "the loan is larger than the collateral allows", 1206: "the pool is closed to new loans", 1207: "too much of the token would be lent out", 1208: "too many positions",
  1210: "it gets no valid price", 1220: "the supply cap is full", 1223: "the token is switched off", 1224: "the collateral is below the pool's minimum",
};
export const reasonOf = (e: Error) => e instanceof ContractError && e.val.k === 0 ? reasons[e.val.v] ?? `error ${e.val.v}` : "the pool stops";

// `lent` and `worth` are dollars at today's prices: the loans, and what the least collateral for them is really worth.
export type Outcome = { refused: string } | { lent: number; worth: number; loans: { symbol: string; amount: number }[] };
export const isBad = (o: Outcome) => "lent" in o && o.lent > o.worth * 1.001;

const amountOf = (r: Reserve, usd: number) => BigInt(Math.floor(usd / r.usd! * r.unit));
const usdOf = (r: Reserve, amount: bigint) => Number(amount) / r.unit * r.usd!;
// What can be borrowed against the token, the largest amounts first.
export function lendable({ reserves, maxPositions }: Pool, token: Reserve) {
  return reserves.filter(r => r.id !== token.id && r.usd && r.enabled && r.owes > 0).map(r => {
    const unused = BigInt(Math.floor(r.maxUse * 1e7)) * r.supplied / 10_000_000n - r.debt;
    return { r, free: unused < r.cash ? unused : r.cash };
  }).filter(x => x.free > 0n).sort((a, b) => usdOf(b.r, b.free) - usdOf(a.r, a.free)).slice(0, Math.max(1, maxPositions - 1));
}
// The most of the token that can still be deposited, or 20 times what the pool could lend.
export function roomFor(pool: Pool, token: Reserve) {
  const enough = amountOf(token, 20 * pool.reserves.reduce((sum, r) => sum + (r.id === token.id || !r.usd ? 0 : usdOf(r, r.cash)), 0)) + 1000n;
  const left = token.cap - token.supplied - token.cap / 1_000_000n;
  return left < enough ? left : enough;
}

// The most that the pool lends against this token in a scene, found by asking its own code again and again.
// `truth` is the token's real price as a factor of today's.
export async function mostLent(pool: Pool, token: Reserve, staged: Scene, truth = 1): Promise<Outcome> {
  const room = roomFor(pool, token), free = lendable(pool, token);
  if (room <= 0n) return { refused: reasons[1220] };
  if (!free.length) return { refused: "the pool has nothing left to lend" };
  const scene = await played(pool, staged);
  const [first] = free, probe = await borrow(pool, token, scene, room, [[first.r.id, BigInt(Math.max(1, Math.ceil(first.r.unit / 100)))]]);
  if (!probe.ok) return { refused: await answerIn(pool, token, scene) === null ? "its price contract gives no price" : reasonOf(probe.e) };
  const accepted = async (deposit: bigint, loans: Loan[]) => (await borrow(pool, token, scene, deposit, loans)).ok;
  const loans: Loan[] = [];
  for (const { r, free: all } of free) {
    let low = 0n, high = all;
    if (await accepted(room, [...loans, [r.id, all]])) low = all;
    else for (let i = 0; i < 26 && high - low > 1n; i++) {
      const middle = (low + high) / 2n;
      if (await accepted(room, [...loans, [r.id, middle]])) low = middle; else high = middle;
    }
    if (low > 0n) loans.push([r.id, low]);
  }
  let low = 0n, high = room;
  for (let i = 0; i < 60 && high - low > high / 10_000n + 1n; i++) {
    const middle = high > 1000n && low === 0n ? high / 16n : (low + high) / 2n;
    if (await accepted(middle, loans)) high = middle; else low = middle;
  }
  const named = loans.map(([id, n]) => ({ r: pool.reserves.find(r => r.id === id)!, n }));
  return { lent: named.reduce((sum, { r, n }) => sum + usdOf(r, n), 0), worth: usdOf(token, high) * truth, loans: named.map(({ r, n }) => ({ symbol: r.symbol, amount: Number(n) / r.unit })) };
}

// Whether the pool lends a cent or two in a scene. Null when it does, else why not.
export async function smallLoan(pool: Pool, token: Reserve, scene: Scene, asOpen = true): Promise<string | null> {
  const room = roomFor(pool, token), [first] = lendable(pool, token);
  if (room <= 0n) return reasons[1220];
  if (!first) return "the pool has nothing left to lend";
  const run = await borrow(pool, token, scene, room, [[first.r.id, BigInt(Math.max(1, Math.ceil(first.r.unit / 100)))]], asOpen);
  return run.ok ? null : reasonOf(run.e);
}
