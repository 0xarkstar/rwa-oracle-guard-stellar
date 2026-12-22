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

// "26 s", "4 min", "1 d 22 h".
export function span(secs: number) {
  const n = Math.max(0, secs);
  if (n < 90) return `${Math.round(n)} s`;
  if (n < 5400) return `${Math.round(n / 60)} min`;
  if (n < 36 * 3600) return `${Math.round(n / 3600)} h`;
  const days = Math.floor(n / 86_400), hours = Math.floor((n % 86_400) / 3600);
  return hours && days < 3 ? `${days} d ${hours} h` : `${days} d`;
}

// "6 min 40 s".
export const lasting = (secs: number) => `${Math.floor(secs / 60)} min ${secs % 60} s`;

export const bucketSecs = 300;
// A refreshed guard stores a round every bucket. Older than two buckets means nobody refreshes it.
export const isOld = (roundTs: number, now: number) => now - roundTs > 2 * bucketSecs;
