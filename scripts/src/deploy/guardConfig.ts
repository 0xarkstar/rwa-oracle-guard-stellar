import { Address, type contract, xdr } from "@stellar/stellar-sdk";
import type { deployment } from "../testnet.js";

const reasons = [
  "SOURCES_LOW", "NO_SOURCES", "DISPERSION", "NAV_STALE", "FX_STALE", "NAV_DEVIATION",
  "NAV_JUMP", "CLOSED_MARKET_MOVE", "SNAPSHOT_STALE", "THIN_MARKET", "ISSUER_FREEZE",
  "REDEMPTIONS_PAUSED", "CHALLENGED", "ADMIN_HALT", "FALLBACK_PRICE",
  "SOURCE_CHANGE", "REFRESH_REQUIRED", "NAV_DISAGREE",
];

export function decodeReasons(bits: number) {
  return reasons.filter((_, bit) => bits & (1 << bit));
}

type Asset = { tag: "Stellar" | "Other"; values: [string] };

export function assetScVal({ tag, values: [value] }: Asset) {
  const payload = tag === "Stellar" ? Address.fromString(value).toScVal() : xdr.ScVal.scvSymbol(value);
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(tag), payload]);
}

export function guardConstructorArgs(spec: contract.Spec, admin: string, guardian: string) {
  const { inputs } = spec.getFunc("__constructor");
  if (inputs.length === 1) return spec.funcArgsToScVals("__constructor", { admin });
  if (inputs.length !== 3) throw new Error("Unexpected guard constructor");
  return spec.funcArgsToScVals("__constructor", { admin, guardian, [inputs[2].name.toString()]: 300n });
}

function sep40(contract: string, asset: Asset, max_age_secs = 900n) {
  return { source: { tag: "Sep40", values: [{ contract, asset }] }, max_age_secs };
}

function weekdays(open_minute: number, close_minute: number) {
  return { always_open: false, weekday_mask: 0b11111, open_minute, close_minute };
}

export function assetConfigs(d: ReturnType<typeof deployment>,
  ids: { challenge: string; sdexFeed: string; secondaryFeed: string }) {
  const { publicKeys: keys, externalOracles: oracles } = d;
  const tUSTRY: Asset = { tag: "Stellar", values: [d.assets.tUSTRY.sacId] };
  const CETES: Asset = { tag: "Stellar", values: [d.etherfuseSandbox.assets.CETES.sacId] };
  const XLM: Asset = { tag: "Other", values: ["XLM"] };
  const weekend = 4n * 86_400n;
  const redStone = (feed_id: string, max_age_secs: bigint) => ({
    source: { tag: "RedStone", values: [{ contract: oracles.redStone.contractId, feed_id }] },
    max_age_secs,
  });
  const common = {
    attesters: [], min_attesters: 0, issuer: keys.issuer, challenge_contract: ids.challenge,
    watch_holders: [], fx: [],
  };
  const nav = {
    nav_agree_bps: 10, max_age_secs: weekend, quote: { tag: "Usd", values: [] },
    // NavConfig only accepts whole basis points per day.
    expected_daily_accrual_bps: 1, jump_tolerance_bps: 20,
  };
  const thresholds = {
    max_fallback_age_secs: 3600n, min_sources: 2, max_dispersion_bps: 50, nav_dev_caution_bps: 50, nav_dev_halt_bps: 300,
    snapshot_max_age_secs: 3600n, min_volume_24h_usd: 0n, min_trades_24h: 0, closed_move_bps: 50,
  };
  return {
    tUSTRY: {
      asset: tUSTRY,
      config: {
        ...common, token: tUSTRY.values[0], watch_holders: [keys.marketMaker, keys.distributor],
        sources: [sep40(ids.sdexFeed, tUSTRY), sep40(ids.secondaryFeed, tUSTRY)],
        attesters: [keys.attester], min_attesters: 1,
        nav: { ...nav, publishers: [keys.navPublisher, keys.navPublisher2], nav_quorum: 2 },
        thresholds: { ...thresholds, min_volume_24h_usd: 10n ** 14n, min_trades_24h: 2 },
        schedule: weekdays(13 * 60 + 30, 20 * 60),
      },
    },
    CETES: {
      asset: CETES,
      config: {
        ...common, token: CETES.values[0], sources: [redStone("CETES", weekend)],
        fx: [sep40(oracles.reflectorFx.contractId, { tag: "Other", values: ["MXN"] }, weekend)],
        nav: { ...nav, publishers: [keys.navPublisher], nav_quorum: 1, quote: { tag: "Fx", values: [] } },
        thresholds: { ...thresholds, min_sources: 1 },
        schedule: weekdays(14 * 60 + 30, 21 * 60),
      },
    },
    XLM: {
      asset: XLM,
      config: {
        ...common, token: undefined,
        sources: [sep40(oracles.reflectorCex.contractId, XLM), redStone("XLM", 7200n)],
        nav: undefined, thresholds: { ...thresholds, min_sources: 1 },
        schedule: { always_open: true, weekday_mask: 127, open_minute: 0, close_minute: 1440 },
      },
    },
  };
}
