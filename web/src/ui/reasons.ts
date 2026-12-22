import { span } from "../data/format";
import type { BoardAsset } from "../data/live";

type Context = Partial<Pick<BoardAsset, "median" | "nav" | "bandBps" | "navTs" | "navMaxAgeSecs" | "dispersionBps">>;

// Plain words for every flag in shared/guard.ts. `a` is the asset where it is known, `now` the time on the page.
const text: Record<string, (a: Context, now: number) => string> = {
  NO_SOURCES: () => "No price source is fresh.",
  SOURCES_LOW: () => "Too few price sources are fresh.",
  DISPERSION: a => a.dispersionBps ? `The price sources disagree by more than ${a.dispersionBps / 100}%.` : "The price sources disagree.",
  NAV_DEVIATION: a => {
    const off = a.median && a.nav ? Number(a.median) / Number(a.nav) - 1 : 0, bps = Math.abs(off) * 1e4;
    // The limits may have changed since the round, so they are told only where they explain it.
    if (!a.bandBps || bps <= a.bandBps.caution) return "The market price is too far from the issuer's NAV.";
    const [word, limit] = bps > a.bandBps.halt ? ["Halt", a.bandBps.halt] : ["Caution", a.bandBps.caution];
    return `The market price is ${(bps / 100).toFixed(2)}% ${off > 0 ? "above" : "below"} the issuer's NAV. ${word} starts at ${limit / 100}%.`;
  },
  // The limit may have changed since the round, so the numbers are told only where they explain it.
  NAV_STALE: (a, now) => a.navTs && a.navMaxAgeSecs && now - a.navTs > a.navMaxAgeSecs
    ? `The issuer's NAV is ${span(now - a.navTs)} old. The limit is ${span(a.navMaxAgeSecs)}.`
    : "The issuer's NAV is older than its age limit.",
  NAV_DISAGREE: () => "The two NAV publishers disagree.",
  NAV_JUMP: () => "The issuer's NAV moved more than a fund like this can.",
  FX_STALE: () => "The exchange rate used for the NAV is out of date.",
  CLOSED_MARKET_MOVE: () => "The price moved while the home market was closed.",
  SNAPSHOT_STALE: () => "The market depth reading is out of date.",
  THIN_MARKET: () => "There is too little trading to trust the market price.",
  ISSUER_FREEZE: () => "The issuer froze an account the guard watches.",
  REDEMPTIONS_PAUSED: () => "The issuer paused redemptions.",
  CHALLENGED: () => "A bonded challenge against this price is open.",
  ADMIN_HALT: () => "The guard's admin halted this asset.",
  SOURCE_CHANGE: () => "A price source was just changed.",
  REFRESH_REQUIRED: () => "The settings changed and need a new round.",
  FALLBACK_PRICE: () => "The price shown is the last good one.",
};

const holds = "FALLBACK_PRICE";
// The held price comes last: it is a consequence, not a cause.
export const say = (flags: string[], asset: Context = {}, now = 0) =>
  [...flags].sort((x, y) => Number(x === holds) - Number(y === holds)).map(f => text[f]?.(asset, now) ?? f);
