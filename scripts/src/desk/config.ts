import type { PoolPlan } from "../blend/setup.js";
import { poolSettings, reserveSettings } from "../blend/plan.js";
import { assetConfigs } from "../deploy/guardConfig.js";
import { token } from "../deploy/plan.js";
import type { deployment } from "../testnet.js";

// The amounts of contracts/desk/src/test.rs.
export const amounts = {
  // The desk's dUSTRY in each pool, and what a visitor can claim from.
  collateral: 120_000n * token, stock: 1_000_000n * token,
  // The desk's dUSD: rounding in Blend's favour, and 1 dUSD per claim.
  reserve: 100_000n * token,
  // Our loan supply in each pool. An attack at USD 10 asks 972,000, visitors' loans on the whole stock 878,000.
  liquidity: 2_000_000n * token,
};

// All pools get exactly these values. Only the oracle address differs. The cap is above
// all the dUSTRY there is, so nobody can fill it. dUSD is no collateral and dUSTRY cannot be borrowed: a price that errs low would
// make it cheap to owe.
export const plan: PoolPlan = {
  pool: { ...poolSettings, name: "RWA guard desk" },
  reserves: {
    collateral: { ...reserveSettings.collateral, l_factor: 0, supply_cap: 1_200_000n * token },
    borrowable: { ...reserveSettings.borrowable, c_factor: 0 },
  },
};

// A copied price is used for half an hour, then the pools stop lending. collateral_price needs this plus its
// max_gap_secs below its window_secs, or one old low price would count for too long.
const marketAge = 1800n;

// The limits of the live tUSTRY, on the desk's own feeds. As in the playground, both guards leave out what
// depends on the hour or on other parties: market hours, the market snapshot and the token freeze.
export function guardConfigs(d: ReturnType<typeof deployment>,
  { desk, feedA, feedB, collateral, loan }: Record<"desk" | "feedA" | "feedB" | "collateral" | "loan", string>) {
  const live = assetConfigs(d, { challenge: feedA, sdexFeed: feedA, secondaryFeed: feedB });
  const { nav, thresholds } = live.tUSTRY.config;
  const config = (asset: string, max_age_secs: bigint, value?: object) => ({
    sources: [feedA, feedB].map(contract => ({
      source: { tag: "Sep40", values: [{ contract, asset: { tag: "Stellar", values: [asset] } }] }, max_age_secs,
    })),
    fx: [], token: undefined, watch_holders: [], nav: value,
    thresholds: { ...thresholds, min_volume_24h_usd: 0n, min_trades_24h: 0 },
    schedule: live.XLM.config.schedule, attesters: [], min_attesters: 0,
    // A feed can sign nothing, so nobody holds this role.
    issuer: feedA, challenge_contract: undefined,
  });
  return {
    marketOnly: config(collateral, marketAge),
    withValue: config(collateral, marketAge, { ...nav, publishers: [desk], nav_quorum: 1 }),
    // The desk writes the dollar's price every 12 hours only.
    loan: config(loan, 86_400n),
  };
}

// contracts/collateral_price between the comparing pool and its guard: a real fall counts after two hours of
// observations at most 15 minutes apart, and only while the market is within 10% of the answer.
export const comparing = ["guard", "collateral_price"] as const;
export type Comparing = typeof comparing[number];
export const lowerPriceArgs = (guard: string, collateral: string) => ({
  guard, collateral: [{ tag: "Stellar", values: [collateral] }], wait_secs: 7200n, window_secs: 3000n, max_gap_secs: 900n, max_drop_bps: 1000,
});
