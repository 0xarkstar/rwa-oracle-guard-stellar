// Contract values as the host handles them. Bytes and strings are kept as text with one character per byte.
export type Num = "u64" | "i64" | "time" | "dur" | "u128" | "i128" | "u256" | "i256";
export type Val =
  | { t: "true" | "false" | "void" }
  | { t: "u32" | "i32"; v: number }
  // `k` is the type of the error: 0 for a contract's own.
  | { t: "err"; v: number; k: number }
  | { t: Num; v: bigint }
  | { t: "bytes" | "str" | "sym" | "addr"; v: string }
  | { t: "vec"; v: Val[] }
  | { t: "map"; v: [Val, Val][] };
export type Of<T extends Val["t"]> = Val & { t: T };
export type MapVal = Of<"map">;

const sym = (v: string): Val => ({ t: "sym", v });
export const V = {
  sym,
  void: { t: "void" } as Val,
  bool: (v: boolean): Val => ({ t: v ? "true" : "false" }),
  u32: (v: number): Val => ({ t: "u32", v }),
  u64: (v: bigint | number): Val => ({ t: "u64", v: BigInt(v) }),
  i128: (v: bigint | number): Val => ({ t: "i128", v: BigInt(v) }),
  addr: (v: string): Val => ({ t: "addr", v }),
  vec: (v: Val[]): Val => ({ t: "vec", v }),
  map: (o: Record<string, Val>): MapVal => ({ t: "map", v: Object.keys(o).sort().map(k => [sym(k), o[k]]) }),
};

// The network's order of value types, which decides comparisons between two of them.
const rank: Record<Val["t"], number> = {
  false: 0, true: 0, void: 1, err: 2, u32: 3, i32: 4, u64: 5, i64: 6, time: 7, dur: 8, u128: 9, i128: 10, u256: 11, i256: 12,
  bytes: 13, str: 14, sym: 15, vec: 16, map: 17, addr: 18,
};
// Addresses are compared by their bytes. The reader of the chain knows how to decode them.
let addressKey = (address: string) => address;
export const setAddressKey = (key: (address: string) => string) => { addressKey = key; };

const order = <T>(a: T, b: T) => a < b ? -1 : a > b ? 1 : 0;
function inTurn(a: Val[], b: Val[]) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = cmp(a[i], b[i]);
    if (c) return c;
  }
  return order(a.length, b.length);
}
export function cmp(a: Val, b: Val): number {
  if (rank[a.t] !== rank[b.t]) return order(rank[a.t], rank[b.t]);
  if (a.t === "true" || a.t === "false") return order(Number(a.t === "true"), Number(b.t === "true"));
  if (a.t === "void") return 0;
  if (a.t === "err" && b.t === "err") return order(a.k, b.k) || order(a.v, b.v);
  if (a.t === "vec" && b.t === "vec") return inTurn(a.v, b.v);
  if (a.t === "map" && b.t === "map") return inTurn(a.v.flat(), b.v.flat());
  if (a.t === "addr" && b.t === "addr") return order(addressKey(a.v), addressKey(b.v));
  return order((a as { v: string | bigint | number }).v, (b as { v: string | bigint | number }).v);
}

export const toHex = (bytes: string) => [...bytes].map(c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
// One text per value, also the key of a storage entry.
export function show(v: Val): string {
  switch (v.t) {
    case "vec": return `[${v.v.map(show)}]`;
    case "map": return `{${v.v.map(([k, x]) => `${show(k)}:${show(x)}`)}}`;
    case "bytes": return "b" + toHex(v.v);
    case "true": case "false": case "void": return v.t;
    default: return String(v.v);
  }
}
// As ordinary JavaScript values. A map gets the texts of its keys.
export function plain(v: Val): any {
  switch (v.t) {
    case "vec": return v.v.map(plain);
    case "map": return Object.fromEntries(v.v.map(([k, x]) => [show(k), plain(x)]));
    case "void": return null;
    case "true": case "false": return v.t === "true";
    default: return v.v;
  }
}
export const field = (v: Val | null | undefined, key: string) => v?.t === "map" ? v.v.find(([k]) => k.t === "sym" && k.v === key)?.[1] : undefined;

export const text = (bytes: Uint8Array) => {
  let out = "";
  for (const b of bytes) out += String.fromCharCode(b);
  return out;
};
export const bytes = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0));
