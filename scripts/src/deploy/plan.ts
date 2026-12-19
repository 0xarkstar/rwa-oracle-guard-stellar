import { readFileSync } from "node:fs";
import { deploymentFile, network, type deployment } from "../testnet.js";
import type { getMarketSnapshot } from "../market.js";
import type { assetConfigs } from "./guardConfig.js";

export const modules = {
  guard: "guard", challenge: "challenge", predictionMarket: "prediction_market",
  sdexFeed: "mocks", secondaryFeed: "mocks",
} as const;
export type Instance = keyof typeof modules;
export const instances = Object.keys(modules) as Instance[];
export type Contracts = Record<Instance, string>;
export type Markets = { guard: string; naive: string; expiryTs: number; closeTs: number };
export type Deployment = ReturnType<typeof deployment> & {
  contracts?: Contracts;
  markets?: Markets;
  pending?: {
    contracts: Partial<Contracts>;
    completed: string[];
    markets?: Partial<Markets>;
    transaction?: { step: string; hash: string };
  };
};

export function loadDeployment(): Deployment {
  const d = JSON.parse(readFileSync(deploymentFile, "utf8"));
  if (d.status !== "deployed" || d.networkPassphrase !== network.networkPassphrase) {
    throw new Error("Run testnet bootstrap first");
  }
  return d;
}

export function deploymentAction(force: boolean, id: string | undefined,
  chainHash: string | undefined, builtHash: string) {
  if (force || !id) return "deploy";
  if (chainHash === builtHash) return "reuse";
  throw new Error(`Missing or changed contract ${id}. Use --force to replace the linked deployment`);
}

export const scale = 10n ** 14n;
export const token = 10n ** 7n;

export function decimal(value: bigint, unit = scale) {
  return `${value / unit}.${String(value % unit).padStart(String(unit).length - 1, "0")}`;
}

export function challengeConfig(guard: string, bond_token: string, arbiter: string) {
  return {
    guard, bond_token, arbiter, base_bond: 10n * token, reward: 5n * token,
    reveal_min_ledgers: 1, reveal_max_secs: 600n, dispute_window_secs: 300n,
    max_caution_secs: 1800n, escalation_bps: 10000, escalation_window_secs: 3600n,
    resolve_timeout_secs: 1800n,
  };
}

// RedStone quotes USD/CETES with 8 decimals. Reflector quotes USD/MXN.
export function cetesNav(usd: bigint, fx: bigint, decimals: number) {
  if (usd <= 0n || fx <= 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
    throw new Error("Invalid CETES or MXN price");
  }
  return usd * 10n ** 6n * 10n ** BigInt(decimals) / fx;
}

export function marketSeed(book: Awaited<ReturnType<typeof getMarketSnapshot>>) {
  function units(s: string) {
    const [whole, fraction = ""] = s.split(".");
    return BigInt(whole) * scale + BigInt(fraction.padEnd(14, "0"));
  }
  if (!book.bestAsk || !book.bestBid) throw new Error("Need both sides of the tUSTRY/tUSDC order book");
  return {
    mid: (units(book.bestAsk) + units(book.bestBid)) / 2n,
    snapshot: {
      ts: BigInt(book.ts), volume_24h_usd: units(book.volume24hUsd), depth_usd: units(book.depthUsd),
      trades_24h: book.trades24h, unique_traders_24h: book.uniqueTraders24h,
    },
  };
}

export function marketSpecs(ids: Contracts, asset: ReturnType<typeof assetConfigs>["tUSTRY"]["asset"],
  collateral: string, expiryTs: number, deviationSupported: boolean) {
  const common = {
    asset, collateral, close_ts: BigInt(expiryTs - 600), expiry_ts: BigInt(expiryTs),
    settle_window_secs: 900n, max_defer_secs: 3600n,
  };
  const when = new Date(expiryTs * 1000).toISOString();
  const price = {
    condition: { tag: "PriceAbove", values: [101n * scale / 100n] },
    question: `Will tUSTRY trade above USD 1.01 at ${when}?`,
  };
  return {
    guard: {
      ...common, oracle: ids.guard, oracle_kind: { tag: "Guard" },
      ...(deviationSupported ? {
        condition: { tag: "NavDeviationAbove", values: [100] },
        question: `Will tUSTRY trade more than 1% from NAV at ${when}?`,
      } : price),
    },
    naive: { ...common, oracle: ids.sdexFeed, oracle_kind: { tag: "Sep40Only" }, ...price },
  };
}
