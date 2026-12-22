import type { Price } from "./detect.js";

// The value this project sets for tUSTRY as its issuer. The demo market and the scripts
// also trade and vote at USD 1.00, so it does not grow. The guard allows 1 bp per day.
// Never replace it with the NAV the guard has accepted: a false vote would feed itself.
const tUSTRY = { price: 10n ** 14n, timestamp: 1_797_905_682n, dailyBps: 0 };

export function scheduledNav(now: bigint, { price, timestamp, dailyBps }: Price & { dailyBps: number } = tUSTRY) {
  if (now <= timestamp) return price;
  return price + price * BigInt(dailyBps) * (now - timestamp) / (10_000n * 86_400n);
}
