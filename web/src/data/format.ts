export const priceDecimals = 14;
export const tokenDecimals = 7;

// Exact decimal text. Trailing zeros are dropped down to `min` places.
export function decimal(value: bigint | string, decimals: number, min = 0) {
  const n = BigInt(value);
  const digits = String(n < 0n ? -n : n).padStart(decimals + 1, "0");
  const point = digits.length - decimals;
  const fraction = digits.slice(point).replace(/0+$/, "").padEnd(min, "0");
  return (n < 0n ? "-" : "") + digits.slice(0, point) + (fraction && "." + fraction);
}

export const usd = (value: bigint | string) => decimal(value, priceDecimals, 2);
export const token = (value: bigint | string) => decimal(value, tokenDecimals);

const units = [["day", 86_400], ["hour", 3600], ["minute", 60], ["second", 1]] as const;

// The two largest units, for example "2 days 3 hours".
export function age(secs: number) {
  let rest = Math.max(0, Math.floor(secs));
  const first = units.findIndex(([, size]) => rest >= size);
  if (first < 0) return "0 seconds";
  const parts = [];
  for (const [name, size] of units.slice(first, first + 2)) {
    const n = Math.floor(rest / size);
    rest %= size;
    if (n) parts.push(`${n} ${name}${n === 1 ? "" : "s"}`);
  }
  return parts.join(" ");
}

export const bucketSecs = 300;

// The keeper stores a round every bucket. Older than two buckets means it is not running.
export function lastRound(roundTs: number, now: number) {
  const ageSecs = Math.max(0, now - roundTs);
  return { ageSecs, old: ageSecs > 2 * bucketSecs, text: `last round ${age(ageSecs)} ago` };
}

// One sentence per flag in shared/guard.ts.
const sentences: Record<string, string> = {
  SOURCES_LOW: "Fewer price sources are fresh than this asset requires.",
  NO_SOURCES: "No price source has a fresh price.",
  DISPERSION: "The price sources disagree with each other by more than the limit.",
  NAV_STALE: "The issuer's net asset value is missing or too old.",
  FX_STALE: "There is no usable exchange rate to convert the net asset value to dollars.",
  NAV_DEVIATION: "The market price is too far from the issuer's net asset value.",
  NAV_JUMP: "A new net asset value moved more than allowed and is waiting.",
  CLOSED_MARKET_MOVE: "The price moved too far while the asset's market is closed.",
  SNAPSHOT_STALE: "The market activity report is missing or too old.",
  THIN_MARKET: "Too little was traded in the last 24 hours to trust the market price.",
  ISSUER_FREEZE: "The issuer froze the asset, or a watched holder is no longer authorized.",
  REDEMPTIONS_PAUSED: "The issuer paused redemptions.",
  CHALLENGED: "A bonded challenge against this asset is open.",
  ADMIN_HALT: "The guard's admin or guardian halted this asset.",
  FALLBACK_PRICE: "The price shown is an earlier one, not a fresh one.",
  SOURCE_CHANGE: "A change of price sources or limits is still in its waiting period.",
  REFRESH_REQUIRED: "The guard needs a fresh evaluation before it can return to normal.",
  NAV_DISAGREE: "The net asset value publishers disagree, so no new value was accepted.",
};

export function explain(flag: string) {
  const sentence = sentences[flag];
  if (!sentence) throw new Error("No sentence for reason " + flag);
  return sentence;
}
