// Bit positions in contracts/guard/src/types.rs.
const flags = [
  "SOURCES_LOW", "NO_SOURCES", "DISPERSION", "NAV_STALE", "FX_STALE", "NAV_DEVIATION",
  "NAV_JUMP", "CLOSED_MARKET_MOVE", "SNAPSHOT_STALE", "THIN_MARKET", "ISSUER_FREEZE",
  "REDEMPTIONS_PAUSED", "CHALLENGED", "ADMIN_HALT", "FALLBACK_PRICE", "SOURCE_CHANGE", "REFRESH_REQUIRED",
  "NAV_DISAGREE",
];

export function reasons(mask: number) {
  return flags.filter((_, bit) => mask & (1 << bit));
}
