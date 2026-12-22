import { assetConfigs } from "../deploy/guardConfig.js";
import type { deployment } from "../testnet.js";

export const asset = { tag: "Other", values: ["tUSTRY"] } as { tag: "Other"; values: [string] };

// The limits and the feed age of the live tUSTRY, on the playground's own feeds.
// Three checks depend on the hour or on other parties and are off in both guards:
// market hours, the attested market snapshot and the token freeze.
export function guardConfigs(d: ReturnType<typeof deployment>,
  { playground, feedA, feedB }: { playground: string; feedA: string; feedB: string }) {
  const live = assetConfigs(d, { challenge: feedA, sdexFeed: feedA, secondaryFeed: feedB });
  const { nav, thresholds, sources } = live.tUSTRY.config;
  const withoutNav = {
    sources: [feedA, feedB].map((contract, i) => ({
      ...sources[i], source: { tag: "Sep40", values: [{ contract, asset }] },
    })),
    fx: [], token: undefined, watch_holders: [], nav: undefined,
    thresholds: { ...thresholds, min_volume_24h_usd: 0n, min_trades_24h: 0 },
    schedule: live.XLM.config.schedule, attesters: [], min_attesters: 0,
    // A mock feed can sign nothing, so nobody holds this role.
    issuer: feedA, challenge_contract: undefined,
  };
  return { withoutNav, withNav: { ...withoutNav, nav: { ...nav, publishers: [playground], nav_quorum: 1 } } };
}
