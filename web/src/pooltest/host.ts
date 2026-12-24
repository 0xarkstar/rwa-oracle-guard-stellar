import { bytes, cmp, show, text, V, type MapVal, type Num, type Of, type Val } from "./values";

// A small Soroban host: runs the WebAssembly of deployed contracts on ledger entries read from a public server, with chosen
// contracts replaced. Nothing is signed or sent. It leaves out fees, limits on work and the life of entries, and grants every
// authorisation. Whatever it does not know stops the run as Unsupported, because a guess could look like a contract's refusal.

// A contract refused. `val` is the error that its caller sees.
export class ContractError extends Error {
  constructor(readonly val: Of<"err">, message = `contract error ${val.v}`) { super(message); }
}
export class Unsupported extends Error {}
export type EntryKey = { c: string; k: Val; t: number };
// The run needs this entry, or the code of contract `c`.
export class NeedEntry extends Error {
  constructor(readonly entry: EntryKey | { code: string }) { super("need entry"); }
}

const small = { false: 0, true: 1, void: 2, err: 3, u32: 4, i32: 5, u64: 6, i64: 7, time: 8, dur: 9, u128: 10, i128: 11, u256: 12, i256: 13, sym: 14 } as const;
const smallName = Object.keys(small) as (keyof typeof small)[];
const large = { u64: 64, i64: 65, time: 66, dur: 67, u128: 68, i128: 69, u256: 70, i256: 71, bytes: 72, str: 73, sym: 74, vec: 75, map: 76, addr: 77 } as const;
const bits: Record<Num, number> = { u64: 64, i64: 64, time: 64, dur: 64, u128: 128, i128: 128, u256: 256, i256: 256 };
const isNum = (t: string): t is Num => t in bits;
const numeric = (v: Val): v is Of<Num> => isNum(v.t);
const signed = (t: Num) => t.startsWith("i");
const fits = (v: bigint, t: Num, width = bits[t]) => (signed(t) ? BigInt.asIntN(width, v) : BigInt.asUintN(width, v)) === v;
const letters = "_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const s64 = (v: bigint) => BigInt.asIntN(64, v), u64 = (v: bigint) => BigInt.asUintN(64, v);

// The storage types of the host: temporary 0, persistent 1, instance 2.
const places = ["temporary", "persistent", "instance"];
export const entryKey = ({ c, k, t }: EntryKey) => `${c}|${places[t]}|${show(k)}`;

const trap = (why: string): never => { throw new ContractError({ t: "err", v: 6, k: 2 }, `the contract stopped: ${why}`); };
// `unreachable` is how contract code gives up. Every other trap could be a mistake of this host.
export const gaveUp = (e: unknown) => e instanceof WebAssembly.RuntimeError && /unreachable/i.test(e.message);

// What a feed says about itself. A replaced contract still answers this with its own code.
const describing = ["base", "decimals", "resolution"];
export type Native = Record<string, (host: Host, args: Val[]) => Val>;
export type HostOptions = {
  // Null marks an entry that does not exist.
  state: Map<string, Val | null>;
  // The code of a contract, or null for a token without code.
  code: (contract: string) => WebAssembly.Module | null;
  native?: Record<string, Native | undefined>; time: number; seq: number;
};
type Imports = Record<string, Record<string, (...args: bigint[]) => bigint>>;

export class Host {
  readonly native: Record<string, Native | undefined>;
  // What this run wrote. The state itself stays as it was read.
  written = new Map<string, Val | null>();
  // Every call as contract, function and arguments, in order.
  readonly calls: { c: string; fn: string; args: Val[] }[] = [];
  time: bigint;
  private objects: Val[] = [];
  private stack: string[] = [];

  constructor(private readonly options: HostOptions) {
    this.native = { ...options.native };
    this.time = BigInt(options.time);
  }

  read(entry: EntryKey): Val | null {
    const key = entryKey(entry), found = this.written.has(key) ? this.written.get(key) : this.options.state.get(key);
    if (found === undefined) throw new NeedEntry(entry);
    return found;
  }

  private from(x: bigint): Val {
    const u = u64(x), tag = Number(u & 0xffn), body = u >> 8n, high = Number(u >> 32n);
    if (tag >= 64) return this.objects[high] ?? trap("unknown object");
    const t = smallName[tag];
    if (!t) throw new Unsupported(`value tag ${tag}`);
    if (t === "u32") return { t, v: high };
    if (t === "i32") return { t, v: high | 0 };
    if (t === "err") return { t, v: high, k: Number(body & 0xffffffn) };
    if (t === "sym") {
      let v = "";
      for (let i = 54n; i >= 0n; i -= 6n) {
        const c = Number((body >> i) & 63n);
        if (c) v += letters[c - 1];
      }
      return { t, v };
    }
    if (isNum(t)) return { t, v: signed(t) ? BigInt.asIntN(56, body) : body };
    return { t };
  }

  private to(v: Val): bigint {
    if (v.t === "void" || v.t === "true" || v.t === "false") return BigInt(small[v.t]);
    if (v.t === "u32" || v.t === "i32") return s64((BigInt.asUintN(32, BigInt(v.v)) << 32n) | BigInt(small[v.t]));
    if (v.t === "err") return s64((BigInt(v.v) << 32n) | (BigInt(v.k) << 8n) | 3n);
    if (v.t === "sym" && v.v.length <= 9 && [...v.v].every(c => letters.includes(c))) {
      return s64(([...v.v].reduce((b, c) => (b << 6n) | BigInt(letters.indexOf(c) + 1), 0n) << 8n) | 14n);
    }
    if (numeric(v) && fits(v.v, v.t, 56)) return s64((BigInt.asUintN(56, v.v) << 8n) | BigInt(small[v.t]));
    this.objects.push(v);
    return s64((BigInt(this.objects.length - 1) << 32n) | BigInt(large[v.t]));
  }

  call(c: string, fn: string, args: Val[]): Val {
    this.calls.push({ c, fn, args });
    const own = this.native[c];
    if (own?.[fn]) return own[fn](this, args);
    if (own && !describing.includes(fn)) throw new Unsupported(`${fn} of a replaced contract`);
    const module = this.options.code(c);
    if (!module) throw new Unsupported(`${fn} of a token without code`);
    // The network does not let a contract call itself again.
    if (this.stack.includes(c)) trap("called again from inside");
    if (this.stack.length > 20) throw new Unsupported("more than 20 nested calls");
    const before = new Map(this.written);
    this.stack.push(c);
    try {
      let memory: WebAssembly.Memory;
      const imports: Imports = this.imports(c, () => memory.buffer);
      for (const { module: group, name } of WebAssembly.Module.imports(module)) {
        (imports[group] ??= {})[name] ??= () => { throw new Unsupported(`host function ${group}.${name}`); };
      }
      const { exports } = new WebAssembly.Instance(module, imports);
      memory = exports.memory as WebAssembly.Memory;
      const f = exports[fn];
      if (typeof f !== "function") throw new ContractError({ t: "err", v: 3, k: 1 }, `the contract has no function ${fn}`);
      const result = this.from(f(...args.map(a => this.to(a))));
      if (result.t === "err") throw new ContractError(result);
      return result;
    } catch (e) {
      this.written = before;
      throw e;
    } finally {
      this.stack.pop();
    }
  }

  private imports(self: string, buffer: () => ArrayBuffer): Imports {
    const h = this, nothing = 2n, r = (v: Val) => h.to(v), pos = (x: bigint) => Number(u64(x) >> 32n);
    const done = () => nothing, count = (n: number) => r(V.u32(n));
    const g = (x: bigint) => h.from(x);
    function as<T extends Val["t"]>(x: bigint, ...types: T[]) {
      const v = h.from(x);
      if (!types.includes(v.t as T)) trap(`${v.t} where ${types} was expected`);
      return v as Of<T>;
    }
    const vec = (x: bigint) => as(x, "vec").v, map = (x: bigint) => as(x, "map").v, blob = (x: bigint) => as(x, "bytes").v;
    const int = (x: bigint) => { const v = h.from(x); return numeric(v) ? v.v : trap("a number was expected"); };
    const address = (x: bigint) => as(x, "addr").v, words = (x: bigint) => as(x, "sym").v;

    // The memory of the running contract.
    const view = () => new DataView(buffer()), chars = (p: number, n: number) => text(new Uint8Array(buffer(), p, n));
    const values = (p: number, n: number) => Array.from({ length: n }, (_, i) => g(view().getBigInt64(p + i * 8, true)));
    const store = (p: number, all: Val[]) => all.map(r).forEach((x, i) => view().setBigInt64(p + i * 8, x, true));
    const name = (p: number, i: number) => chars(view().getUint32(p + i * 8, true), view().getUint32(p + i * 8 + 4, true));
    const names = (p: number, n: number) => Array.from({ length: n }, (_, i) => name(p, i));
    const copyOut = (s: string, from: bigint, to: bigint, n: bigint) => {
      if (pos(from) + pos(n) > s.length) trap("copy past the end");
      new Uint8Array(buffer(), pos(to), pos(n)).set(bytes(s.slice(pos(from), pos(from) + pos(n))));
      return nothing;
    };

    const at = <T>(list: T[], i: number): T => i >= 0 && i < list.length ? list[i] : trap("index out of range");
    const lookup = (m: MapVal["v"], k: Val) => m.findIndex(e => cmp(e[0], k) === 0);
    const asMap = (v: MapVal["v"]) => r({ t: "map", v: v.sort((a, b) => cmp(a[0], b[0])) });
    const list = (v: Val[]) => r(V.vec(v)), blobOf = (v: string) => r({ t: "bytes", v });

    const num = (t: Num, v: bigint) => fits(v, t) ? r({ t, v }) : trap("overflow");
    const div = (a: bigint, b: bigint) => b === 0n ? trap("division by zero") : a / b;
    const rem = (a: bigint, b: bigint) => { const m = b === 0n ? trap("division by zero") : a % b; return m < 0n ? m + (b < 0n ? -b : b) : m; };
    const math = (t: Num) => (f: (a: bigint, b: bigint) => bigint) => (a: bigint, b: bigint) => num(t, f(int(a), int(b)));
    const signedMath = math("i256"), unsignedMath = math("u256");
    const toBytes = (v: bigint) => { let s = "", rest = BigInt.asUintN(256, v); for (let i = 0; i < 32; i++, rest >>= 8n) s = String.fromCharCode(Number(rest & 255n)) + s; return blobOf(s); };
    const fromBytes = (x: bigint) => { const b = blob(x); if (b.length !== 32) trap("not 32 bytes"); return [...b].reduce((v, c) => (v << 8n) | BigInt(c.charCodeAt(0)), 0n); };
    const part = (shift: bigint) => (x: bigint) => s64(int(x) >> shift);
    const four = (a: bigint, b: bigint, c: bigint, d: bigint) => (u64(b) << 128n) | (u64(c) << 64n) | u64(d) | (a << 192n);

    const place = (t: bigint) => { const n = Number(t); return n in places ? n : trap("unknown storage"); };
    const entry = (k: bigint, t: bigint): EntryKey => ({ c: self, k: g(k), t: place(t) });

    return {
      x: {
        _: done, 0: (a, b) => BigInt(cmp(g(a), g(b))), 1: done, 3: () => count(h.options.seq), 4: () => r(V.u64(h.time)),
        5: e => { throw new ContractError(as(e, "err")); }, 7: () => r(V.addr(self)), 8: () => count(h.options.seq + 3_110_399),
      },
      i: {
        _: v => r(V.u64(u64(v))), 0: part(0n), 1: v => r({ t: "i64", v }), 2: part(0n),
        3: (a, b) => r({ t: "u128", v: (u64(a) << 64n) | u64(b) }), 4: part(0n), 5: part(64n),
        6: (a, b) => r({ t: "i128", v: (a << 64n) | u64(b) }), 7: part(0n), 8: part(64n),
        9: (a, b, c, d) => r({ t: "u256", v: BigInt.asUintN(256, four(a, b, c, d)) }), a: x => r({ t: "u256", v: fromBytes(x) }), b: x => toBytes(int(x)),
        c: part(192n), d: part(128n), e: part(64n), f: part(0n),
        g: (a, b, c, d) => r({ t: "i256", v: four(a, b, c, d) }), h: x => r({ t: "i256", v: BigInt.asIntN(256, fromBytes(x)) }), i: x => toBytes(int(x)),
        j: part(192n), k: part(128n), l: part(64n), m: part(0n),
        n: unsignedMath((a, b) => a + b), o: unsignedMath((a, b) => a - b), p: unsignedMath((a, b) => a * b), q: unsignedMath(div), r: unsignedMath(rem),
        v: signedMath((a, b) => a + b), w: signedMath((a, b) => a - b), x: signedMath((a, b) => a * b), y: signedMath(div), z: signedMath(rem),
        A: (a, n) => num("i256", int(a) ** BigInt(as(n, "u32").v)),
      },
      m: {
        _: () => asMap([]), 0: (m, k, v) => { const key = g(k); return asMap([...map(m).filter(e => cmp(e[0], key) !== 0), [key, g(v)]]); },
        1: (m, k) => r(at(map(m), lookup(map(m), g(k)))[1]),
        2: (m, k) => { const all = map(m), i = lookup(all, g(k)); at(all, i); return asMap(all.filter((_, j) => j !== i)); },
        3: m => count(map(m).length), 4: (m, k) => r(V.bool(lookup(map(m), g(k)) >= 0)),
        5: (m, i) => r(at(map(m), pos(i))[0]), 6: (m, i) => r(at(map(m), pos(i))[1]), 7: m => list(map(m).map(e => e[0])), 8: m => list(map(m).map(e => e[1])),
        9: (k, v, n) => { const all = values(pos(v), pos(n)); return asMap(names(pos(k), pos(n)).map((s, i) => [V.sym(s), all[i]])); },
        a: (m, k, v, n) => {
          const all = map(m), keys = names(pos(k), pos(n));
          if (all.length !== keys.length || all.some(([key], i) => key.t !== "sym" || key.v !== keys[i])) trap("a map of another shape");
          store(pos(v), all.map(e => e[1]));
          return nothing;
        },
        // The sparse forms leave out what is void.
        b: (k, v, n) => { const all = values(pos(v), pos(n)); return asMap(names(pos(k), pos(n)).flatMap((s, i) => all[i].t === "void" ? [] : [[V.sym(s), all[i]]])); },
        c: (m, k, v, n) => { const all = map(m); store(pos(v), names(pos(k), pos(n)).map(s => all.find(([key]) => key.t === "sym" && key.v === s)?.[1] ?? V.void)); return nothing; },
      },
      v: {
        _: () => list([]), 0: (v, i, x) => { const all = [...vec(v)]; at(all, pos(i)); all[pos(i)] = g(x); return list(all); }, 1: (v, i) => r(at(vec(v), pos(i))),
        2: (v, i) => { at(vec(v), pos(i)); return list(vec(v).filter((_, j) => j !== pos(i))); }, 3: v => count(vec(v).length),
        4: (v, x) => list([g(x), ...vec(v)]), 5: v => { at(vec(v), 0); return list(vec(v).slice(1)); },
        6: (v, x) => list([...vec(v), g(x)]), 7: v => { at(vec(v), 0); return list(vec(v).slice(0, -1)); },
        8: v => r(at(vec(v), 0)), 9: v => r(at(vec(v), vec(v).length - 1)),
        a: (v, i, x) => { const all = [...vec(v)]; if (pos(i) > all.length) trap("index out of range"); all.splice(pos(i), 0, g(x)); return list(all); },
        b: (a, b) => list([...vec(a), ...vec(b)]),
        c: (v, from, to) => { if (pos(from) > pos(to) || pos(to) > vec(v).length) trap("index out of range"); return list(vec(v).slice(pos(from), pos(to))); },
        d: (v, x) => { const X = g(x), i = vec(v).findIndex(y => cmp(y, X) === 0); return i < 0 ? nothing : count(i); },
        e: (v, x) => { const X = g(x), i = vec(v).findLastIndex(y => cmp(y, X) === 0); return i < 0 ? nothing : count(i); },
        // The upper half says whether it was found, the lower half where it is or belongs.
        f: (v, x) => { const X = g(x), all = vec(v), i = all.findIndex(y => cmp(y, X) >= 0), j = i < 0 ? all.length : i; return (i >= 0 && cmp(all[i], X) === 0 ? 1n << 32n : 0n) | BigInt(j); },
        g: (p, n) => list(values(pos(p), pos(n))), h: (v, p, n) => { if (vec(v).length !== pos(n)) trap("a list of another length"); store(pos(p), vec(v)); return nothing; },
      },
      l: {
        _: (k, v, t) => { h.written.set(entryKey(entry(k, t)), g(v)); return nothing; }, 0: (k, t) => r(V.bool(h.read(entry(k, t)) !== null)),
        1: (k, t) => r(h.read(entry(k, t)) ?? trap(`no entry ${show(g(k))}`)), 2: (k, t) => { h.written.set(entryKey(entry(k, t)), null); return nothing; }, 7: done, 8: done,
      },
      d: {
        _: (a, f, v) => r(h.call(address(a), words(f), vec(v))),
        0: (a, f, v) => {
          try { return r(h.call(address(a), words(f), vec(v))); } catch (e) {
            // A caller sees a contract's own error as it is and every other failure as the same one.
            if (e instanceof ContractError) return r(e.val.k === 0 ? e.val : { t: "err", v: 6, k: 2 });
            if (gaveUp(e)) return r({ t: "err", v: 6, k: 2 });
            throw e;
          }
        },
      },
      b: {
        1: (b, from, to, n) => copyOut(blob(b), from, to, n), 3: (p, n) => blobOf(chars(pos(p), pos(n))), 4: () => blobOf(""),
        6: (b, i) => count(at([...blob(b)], pos(i)).charCodeAt(0)), 8: b => count(blob(b).length), b: b => count(at([...blob(b)], 0).charCodeAt(0)),
        e: (a, b) => blobOf(blob(a) + blob(b)), f: (b, from, to) => { if (pos(from) > pos(to) || pos(to) > blob(b).length) trap("index out of range"); return blobOf(blob(b).slice(pos(from), pos(to))); },
        g: (s, from, to, n) => copyOut(as(s, "str").v, from, to, n), h: (s, from, to, n) => copyOut(words(s), from, to, n),
        i: (p, n) => r({ t: "str", v: chars(pos(p), pos(n)) }), j: (p, n) => r(V.sym(chars(pos(p), pos(n)))),
        k: s => count(as(s, "str").v.length), l: s => count(words(s).length),
        m: (s, p, n) => { const i = names(pos(p), pos(n)).indexOf(words(s)); return i < 0 ? trap("unknown name") : count(i); },
        n: s => blobOf(as(s, "str").v), o: b => r({ t: "str", v: blob(b) }),
      },
      // Whoever has to agree is taken to agree.
      a: { _: done, 0: done, 1: s => r(V.addr(as(s, "str", "bytes").v)), 2: a => r({ t: "str", v: address(a) }), 3: done },
    };
  }
}
