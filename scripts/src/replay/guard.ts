// The guard's rules for one token priced in US dollars, written from contracts/guard/src: evaluate.rs,
// observations.rs, sources.rs and record() in lib.rs. Not here, because the replay does not use them:
// market hours, trading volume, currency rates, issuer and admin halts, challenges and a change of
// feeds. The price of a halt is the last usable one, without the FALLBACK_PRICE bit.
export const resolution = 300;
const day = 86_400;
const bps = 10_000n;
const historyLength = 64;

export const reason = {
  SOURCES_LOW: 1 << 0, NO_SOURCES: 1 << 1, DISPERSION: 1 << 2, NAV_STALE: 1 << 3, NAV_DEVIATION: 1 << 5, NAV_JUMP: 1 << 6,
};
export const reasonNames = (bits: number) =>
  Object.entries(reason).filter(([, bit]) => bits & bit).map(([name]) => name);

export type Point = { price: bigint; timestamp: number };
export type GuardSettings = {
  feedMaxAge: number; fallbackMaxAge: number; minSources: number; dispersionBps: bigint;
  cautionBps: bigint; haltBps: bigint; navMaxAge: number; dailyAccrualBps: bigint; jumpBps: bigint;
};
export type Report = {
  state: "Normal" | "Caution" | "Halt"; reasons: number; price: bigint;
  value?: bigint; valueTime?: number; median?: bigint; timestamp: number;
};

export const bucket = (time: number) => Math.floor(time / resolution);
const distance = (a: bigint, b: bigint) => a > b ? a - b : b - a;
const band = (base: bigint, limit: bigint) => base * limit / bps;

export class Guard {
  feeds: (Point | undefined)[] = [];
  pendingNav?: Point;
  latest?: Report;
  private nav?: Point;
  private checkpoints: Point[] = [];
  private lastVote = -1;
  private lastNormal?: Point;
  private lastUsable = 0n;
  private history: Point[] = [];

  constructor(private readonly settings: GuardSettings) {}

  publishNav(price: bigint, timestamp: number, now: number) {
    if (price <= 0n || timestamp > now || now - timestamp > this.settings.navMaxAge || timestamp <= this.lastVote) {
      throw new Error("InvalidData");
    }
    this.lastVote = timestamp;
    if (this.withinBound(price, now)) {
      this.nav = { price, timestamp };
      this.pendingNav = undefined;
    } else this.pendingNav = { price, timestamp };
    this.refresh(now);
  }

  // Compares with the accepted value of 24 hours ago, or the oldest one, and with the last one.
  private withinBound(price: bigint, now: number) {
    const points = this.checkpoints, last = points.at(-1);
    if (last) {
      let lo = 0, hi = points.length;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (points[mid].timestamp <= now - day) lo = mid;
        else hi = mid;
      }
      if (this.jumped(price, now, points[lo]) || this.jumped(price, now, last)) return false;
      if (points.length > 1 && last.timestamp === now) points.pop();
    }
    points.push({ price, timestamp: now });
    return true;
  }

  private jumped(price: bigint, now: number, before: Point) {
    const { dailyAccrualBps, jumpBps } = this.settings;
    const allowance = dailyAccrualBps * BigInt(now - before.timestamp) + jumpBps * BigInt(day);
    return distance(price, before.price) > before.price * allowance / (bps * BigInt(day));
  }

  evaluate(now: number): Report {
    const s = this.settings, { nav } = this;
    const prices = this.feeds
      .flatMap(f => f && f.price > 0n && f.timestamp <= now && now - f.timestamp <= s.feedMaxAge ? [f.price] : [])
      .sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    let median: bigint | undefined, reasons = 0, halt = false;
    if (prices.length) {
      const low = prices[(prices.length - 1) >> 1], high = prices[prices.length >> 1];
      median = low + (high - low) / 2n;
      if (prices.length < s.minSources) reasons |= reason.SOURCES_LOW;
    } else {
      reasons |= reason.NO_SOURCES;
      halt = true;
    }
    if (!nav || now - nav.timestamp > s.navMaxAge) reasons |= reason.NAV_STALE;
    if (nav && this.pendingNav) reasons |= reason.NAV_JUMP;
    if (median !== undefined) {
      const mid = median;
      if (prices.some(p => distance(p, mid) > band(mid, s.dispersionBps))) reasons |= reason.DISPERSION;
      if (nav && distance(mid, nav.price) > band(nav.price, s.cautionBps)) {
        reasons |= reason.NAV_DEVIATION;
        halt ||= distance(mid, nav.price) > band(nav.price, s.haltBps);
      }
    }
    const fallback = this.lastNormal && now - this.lastNormal.timestamp <= s.fallbackMaxAge ? this.lastNormal : undefined;
    halt ||= (reasons & reason.NAV_STALE) !== 0 && !fallback;
    const report = { reasons, median, value: nav?.price, valueTime: nav?.timestamp, timestamp: bucket(now) * resolution };
    if (halt || median === undefined) return { ...report, state: "Halt", price: this.lastUsable };
    if (!reasons) return { ...report, state: "Normal", price: median };
    if (!nav) return { ...report, state: "Caution", price: fallback!.price };
    const floor = nav.price - band(nav.price, s.cautionBps), ceiling = nav.price + band(nav.price, s.cautionBps);
    return { ...report, state: "Caution", price: median < floor ? floor : median > ceiling ? ceiling : median };
  }

  refresh(now: number) {
    const report = this.evaluate(now), { state, price, timestamp } = report;
    if (state === "Normal") this.lastNormal = { price, timestamp: now };
    if (state !== "Halt") this.lastUsable = price;
    if (this.latest?.timestamp === timestamp) this.history.pop();
    else if (this.history.length === historyLength) this.history.shift();
    // Zero keeps the place of a halted round.
    this.history.push({ price: state === "Halt" ? 0n : price, timestamp });
    this.latest = report;
    return report;
  }

  // Newest first, without the halted rounds.
  prices(records: number) {
    return this.history.slice(-records).reverse().filter(p => p.price > 0n);
  }
}
