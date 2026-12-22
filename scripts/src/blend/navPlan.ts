import { scValToNative as native, xdr } from "@stellar/stellar-sdk";
import { marketOpen } from "../attack/plan.js";
import { token } from "../deploy/plan.js";
import { underlyingB, underlyingD, type Reserve } from "./math.js";
import type { Transaction } from "../attack/record.js";

// Three pools with the same code and settings. Only the oracle differs.
export const navPools = ["oneFeed", "severalFeeds", "withNav"] as const;
export type NavPool = typeof navPools[number];
export type BlendNav = {
  note: string; guardWithoutNav: string; pools?: Record<NavPool, string>; earlierPools?: Record<NavPool, string>[];
  setup: Transaction[]; pending?: { salt: string; pools: Partial<Record<NavPool, string>> };
};
export const navNote = "guardWithoutNav runs the Wasm of contracts.guard with the same settings, except that its tUSTRY " +
  "has no NAV. oneFeed reads sdexFeed, severalFeeds reads guardWithoutNav, withNav reads contracts.guard.";

function entries(config: xdr.ScVal) {
  if (config.type !== "scvMap" || !config.map) throw new Error("Unexpected asset settings");
  return config.map;
}

export function withoutNav(config: xdr.ScVal) {
  const fields = entries(config);
  if (!fields.some(e => native(e.key) === "nav" && e.val.type === "scvMap")) throw new Error("The settings have no NAV");
  return xdr.ScVal.scvMap(fields.map(e =>
    native(e.key) === "nav" ? new xdr.ScMapEntry({ key: e.key, val: xdr.ScVal.scvVoid() }) : e));
}

// Names of the fields in which two asset settings differ, compared as XDR.
export function configDifferences(a: xdr.ScVal, b: xdr.ScVal) {
  const fields = (config: xdr.ScVal) => new Map(entries(config).map(e => [String(native(e.key)), e.val.toXdr("base64")]));
  const [left, right] = [fields(a), fields(b)];
  return [...new Set([...left.keys(), ...right.keys()])].filter(name => left.get(name) !== right.get(name)).sort();
}

// Outside the session a price move also raises CLOSED_MARKET_MOVE, in the guard without NAV too.
// A run takes about ten minutes, and both guards must recover before the close.
export const minSessionSecs = 1800;
export function sessionError(schedule: Parameters<typeof marketOpen>[0], now: number) {
  if (!marketOpen(schedule, now)) return "The tUSTRY market session is closed";
  if (!marketOpen(schedule, now + minSessionSecs)) return `The tUSTRY market session closes within ${minSessionSecs / 60} minutes`;
}

// What the lender can take out of a pool while its loans stay below max_util. One CETES stays as
// a margin for the interest that accrues before the transaction.
export function withdrawable(r: Reserve, claim: bigint, held: bigint) {
  const debt = underlyingD(r, r.data.d_supply);
  if (!debt) return claim < held ? claim : held;
  const free = underlyingB(r, r.data.b_supply) - (debt * token + BigInt(r.config.max_util) - 1n) / BigInt(r.config.max_util) - token;
  const most = [free, claim, held].reduce((a, b) => a < b ? a : b);
  return most > 0n ? most : 0n;
}

// Takes what is missing from the sources in order. `missing` is what they do not cover.
export function collect<T>(needed: bigint, sources: { from: T; available: bigint }[]) {
  const parts: { from: T; amount: bigint }[] = [];
  let missing = needed > 0n ? needed : 0n;
  for (const { from, available } of sources) {
    const amount = available < missing ? available : missing;
    if (amount <= 0n) continue;
    parts.push({ from, amount });
    missing -= amount;
  }
  return { parts, missing };
}
