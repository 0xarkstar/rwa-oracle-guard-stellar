import { Asset, Networks, StrKey } from "@stellar/stellar-sdk";
import { NoAnswer, type Moment, type World } from "./chain";
import { bothPrices } from "./both";
import { entryKey, Unsupported, type Host } from "./host";
import { field, plain, show, V, type Val } from "./values";

// What the test cannot do is an answer of its own, never a guess.
export class NotTested extends Error {}
// The address does not lead to a pool that this test can read.
export class NotAPool extends Error {}

type Call = Host["calls"][number];
export type Reserve = {
  id: string; symbol: string; unit: number;
  // The shares of its value that count as collateral and as debt.
  lends: number; owes: number; enabled: boolean; maxUse: number; cap: bigint; supplied: bigint; debt: bigint; cash: bigint;
  // Its price today as the oracle gives it, and in dollars. Null when it gives none.
  raw: bigint | null; usd: number | null;
  // What the oracle called to answer.
  sources: Call[];
};
export type Pool = {
  id: string; world: World; at: Moment; oracle: string; name: string; status: number; decimals: number; maxPositions: number; reserves: Reserve[];
  // The oracle's own settings per token, where its storage has them.
  settings: Record<string, { max_dev?: number } | undefined>;
};

export const stellar = (id: string) => V.vec([V.sym("Stellar"), V.addr(id)]);
// The parts of Blend's own record of a token that the test uses.
type Stored = {
  config: { decimals: number; c_factor: number; l_factor: number; max_util: number; supply_cap: bigint; enabled: boolean };
  data: { b_supply: bigint; b_rate: bigint; d_supply: bigint; d_rate: bigint };
};
// Contracts on the main network that give a published value instead of a market price: docs/evidence.md, "Mainnet price sources".
// RedStone's feeds for the tokens with both prices are published values too. For others the name of the feed can say so. What is not
// recognised here counts as an ordinary feed, which claims nothing: our results show for the tokens of `bothPrices` alone.
const publishers = ["CBWUSO5XZICR4FPKAQ4YDIYNZ2T26QMKUHWOSMPMWTXHFP3SJTAXGNCK", "CDMDXJAYS5IJ3AZ7DOBWQBRUQAYB4UFCFWCMMUZRJLRMX4O5RS4ABRL5"];
const redstone = ["CA526Y2NQWGWVVQ7RFFPGAZMU66PSYJ3UC2MTVAV4ZU7OM5BOPHDXUSG", "CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF"];
const isPublished = (feed: string, token: string, asset = "") => publishers.includes(feed) || asset.includes("FUNDAMENTAL") || (redstone.includes(feed) && bothPrices.has(token));
const needed = ["submit", "get_config", "get_reserve_list", "get_reserve"];

// Why a text cannot be the address of a pool, or null.
export function wrongAddress(input: string): string | null {
  if (!input) return "Paste the address of a pool. It starts with C and has 56 characters.";
  if (StrKey.isValidEd25519PublicKey(input)) return "This is the address of an account. A pool's address starts with C.";
  return StrKey.isValidContract(input) ? null : "This is not a contract address. A pool's address starts with C and has 56 characters.";
}

// Reads the pool twice, the second time from what the first left. A transaction can land between the time and the entries, and
// the pool's own code stops on an entry from its future. The time taken after the entries is late enough.
export async function readPool(id: string, world: World): Promise<Pool> {
  try {
    await readAt(id, world, await world.now());
  } catch (e) {
    if (e instanceof NotAPool || e instanceof NoAnswer) throw e;
  }
  return readAt(id, world, await world.now());
}
async function readAt(id: string, world: World, at: Moment): Promise<Pool> {
  const ask = async (c: string, fn: string, ...args: Val[]) => {
    const run = await world.run(at, h => h.call(c, fn, args));
    if (!run.ok) throw new NotTested(`The pool's ${fn} failed: ${run.e.message}`);
    return run.v;
  };
  await world.contracts([id]);
  if (!world.codeOf.has(id)) throw new NotAPool("There is no contract at this address on Stellar's main network.");
  const module = world.module(id), functions = module ? WebAssembly.Module.exports(module).map(e => e.name) : [];
  // Blend's older pools have the same calls for loans and positions, but none for their settings.
  if (needed.some(name => !functions.includes(name))) throw new NotAPool(module
    ? ["submit", "get_positions", "set_reserve"].every(name => functions.includes(name)) ? "This looks like a pool of Blend's first version, which this test does not support. It runs Blend v2 and Precept."
      : "This contract is not a Blend v2 or Precept pool. The test can run those two kinds."
    : "This is the contract of a token, not of a pool.");

  const config = await ask(id, "get_config"), listed = await ask(id, "get_reserve_list"), oracle = plain(field(config, "oracle") ?? V.void);
  if (typeof oracle !== "string" || listed.t !== "vec") throw new NotTested("The pool's settings have a shape that this test does not know.");
  const ids = listed.v.map(plain) as string[], entry = (name: string, a: string) => ({ c: id, k: V.vec([V.sym(name), V.addr(a)]), t: 1 });
  const balance = (a: string) => ({ c: a, k: V.vec([V.sym("Balance"), V.addr(id)]), t: 1 });
  await world.contracts([oracle, ...ids]);
  await world.entries(ids.flatMap(a => [entry("ResConfig", a), entry("ResData", a), balance(a)]));
  const newest = ids.map(a => { const e = entry("ResData", a), data = world.state.get(entryKey(e)); return Number(plain(field(data, "last_time") ?? V.u64(0))); });
  if (newest.some(time => time > at.time)) throw new NotTested("The pool changed while we read it. Run the test again.");
  const instance = (c: string, key: string) => world.state.get(`${c}|instance|${key}`), decimals = Number(plain(await ask(oracle, "decimals")));

  const reserves: Reserve[] = [];
  for (const a of ids) {
    const { config: c, data: d } = plain(await ask(id, "get_reserve", V.addr(a))) as Stored, answer = await world.run(at, h => h.call(oracle, "lastprice", [stellar(a)]));
    const held = world.codeOf.get(a) === null ? field(world.state.get(balance(a).c + "|persistent|" + show(balance(a).k)), "amount") ?? V.i128(0) : await ask(a, "balance", V.addr(id));
    const priced = answer.ok && answer.v.t === "map" ? plain(answer.v) : null;
    const native = a === Asset.native().contractId(world.passphrase), symbol = field(instance(a, "METADATA"), "symbol");
    reserves.push({
      id: a, symbol: native ? "XLM" : symbol?.t === "str" ? symbol.v.slice(0, 14) : `${a.slice(0, 4)}…${a.slice(-4)}`, unit: 10 ** c.decimals,
      lends: c.c_factor / 1e7, owes: c.l_factor / 1e7, enabled: c.enabled, maxUse: c.max_util / 1e7, cap: BigInt(c.supply_cap),
      supplied: d.b_supply * d.b_rate / 10n ** 12n, debt: d.d_supply * d.d_rate / 10n ** 12n, cash: BigInt(plain(held)),
      raw: priced?.price ?? null, usd: priced ? Number(priced.price) / 10 ** decimals : null, sources: answer.h.calls.slice(1),
    });
  }
  const assets = instance(oracle, "Assets"), settings: Pool["settings"] = {};
  if (assets?.t === "map") for (const a of ids) settings[a] = plain(assets)[show(stellar(a))];
  const name = instance(id, "Name");
  return {
    id, world, at, oracle, name: name?.t === "str" ? name.v.slice(0, 40) : "This pool", status: Number(plain(field(config, "status") ?? V.void)),
    decimals, maxPositions: Number(plain(field(config, "max_positions") ?? V.u32(2))), reserves, settings,
  };
}

// How a token's price reaches the pool.
export type Wiring =
  // A constant in the oracle. No feed can change it.
  | { kind: "fixed" }
  // One contract with rounds, which the oracle reads itself.
  | { kind: "feed"; feed: string; honest: bigint; published: boolean; step: number }
  // An oracle that collects its sources' prices when somebody calls `refresh`.
  | { kind: "proxy"; proxy: string; sources: { feed: string; honest: bigint; published: boolean }[]; breakers: number; step: number };

const noStep = "We could not read how often this price is stored.";
const reads = ["lastprice", "price", "prices", "last_timestamp"];
export async function wiringOf(pool: Pool, token: Reserve): Promise<Wiring> {
  const { world, at, oracle } = pool, run = (f: (h: Host) => Val) => world.run(at, f);
  if (token.raw === null) throw new NotTested("Its price contract gives no price now.");
  if (!token.sources.length) return { kind: "fixed" };
  const [{ c: feed }] = token.sources;
  if (token.sources.some(x => x.fn === "aggregated_latest")) {
    const [proxy, view, past] = [
      await run(h => h.call(feed, "get_proxy", [stellar(token.id)])), await run(h => h.call(feed, "get_breaker_set_view", [stellar(token.id)])),
      await run(h => h.call(feed, "aggregated_history", [stellar(token.id), V.u32(3)])),
    ];
    if (!proxy.ok || !view.ok || !past.ok) throw new NotTested("We could not read how this price is made.");
    const sources = [];
    for (const { oracle: c, asset: [kind, name] } of plain(proxy.v).sources) {
      const last = await run(h => h.call(c, "lastprice", [V.vec([V.sym(kind), kind === "Stellar" ? V.addr(name) : V.sym(name)])]));
      if (!last.ok || last.v.t !== "map") throw new NotTested("One of the sources of this price does not answer.");
      sources.push({ feed: c as string, honest: plain(last.v).price as bigint, published: isPublished(c, token.id, String(name)) });
    }
    const [older, newer] = plain(past.v).slice(-2), step = newer ? Number(newer.timestamp - older.timestamp) : 0;
    if (!(step > 0)) throw new NotTested(noStep);
    return { kind: "proxy", proxy: feed, sources, breakers: Number(plain(view.v).breaker_count), step };
  }
  const assets = new Set(token.sources.flatMap(x => x.args[0]?.t === "vec" ? [show(x.args[0])] : []));
  if (assets.size > 1 || token.sources.some(x => x.c !== feed || !reads.includes(x.fn))) throw new NotTested("This price is made from several sources in a way that the test does not know.");
  const resolution = await run(h => h.call(feed, "resolution", []));
  if (!resolution.ok) throw new NotTested(noStep);
  const step = Number(plain(resolution.v));
  // The feed's own answer, before the oracle changes it.
  let first: Val | undefined;
  await world.run({
    ...at, native: { [feed]: Object.fromEntries(reads.map(fn => [fn, (h: Host, args: Val[]) => {
      const own = h.native[feed];
      h.native[feed] = undefined;
      try {
        const answer = h.call(feed, fn, args);
        if (fn !== "last_timestamp") first ??= answer.t === "vec" ? answer.v[0] : answer;
        return answer;
      } finally { h.native[feed] = own; }
    }])) },
  }, h => h.call(oracle, "lastprice", [stellar(token.id)]));
  const honest = plain(field(first, "price") ?? V.void);
  if (typeof honest !== "bigint" || !(step > 0 && step <= 86_400)) throw new NotTested("The feed behind this price answers in a way that the test does not know.");
  return { kind: "feed", feed, honest, published: isPublished(feed, token.id), step };
}

// Why something was not tested, in words for the page.
export const whyNot = (e: unknown) => e instanceof NotTested ? e.message
  : e instanceof Unsupported ? `Its contracts use something that our host does not run (${e.message}).` : "Our host stopped on this one.";
