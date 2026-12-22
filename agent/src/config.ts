import { readFileSync } from "node:fs";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import type { Asset } from "./wire.js";

type Token = { issuer: string; sacId: string };
const contractNames = ["guard", "challenge", "predictionMarket", "sdexFeed", "secondaryFeed"] as const;
type Contracts = Record<typeof contractNames[number], string>;
type Network = {
  networkPassphrase: string; rpcUrl: string; horizonUrl: string;
  assets: { tUSTRY: Token; tUSDC: Token };
};
export type Deployment = Network & Contracts & {
  cetes: string;
  markets: (number | string | { id: number | string })[];
  // Two instances of contracts/mirror that repeat the mainnet prices of USTRY. Without them nothing is mirrored.
  mirror?: { market: string; publishedValue: string };
  // The collateral_price contract and the token whose clock the keeper runs.
  collateralPrice?: { contract: string; asset: string };
  // The desk contract, which copies the mirrored prices into its own feeds. Needs `mirror`.
  desk?: string;
};
export class SetupError extends Error {}

export function deployment(file = new URL("../../deployments/testnet.json", import.meta.url)): Deployment {
  let data: Network & { contracts: Contracts; markets: { guard: string; naive: string };
    mirror?: Deployment["mirror"]; collateralPrice?: Deployment["collateralPrice"]; desk?: string;
    etherfuseSandbox: { assets: { CETES: { sacId: string } } } };
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new SetupError("Run testnet bootstrap and contract deployment to create deployments/testnet.json");
  }
  function missing(name: string): never {
    throw new SetupError(`Missing deployments/testnet.json entry ${name}. Run the testnet contract deployment step.`);
  }
  const { networkPassphrase, rpcUrl, horizonUrl, contracts, markets, assets, etherfuseSandbox, mirror, collateralPrice, desk } = data;
  if (networkPassphrase !== Networks.TESTNET) throw new SetupError("Expected Stellar testnet");
  for (const name of contractNames) {
    if (!contracts?.[name]) missing(`contracts.${name}`);
  }
  for (const name of ["guard", "naive"] as const) {
    if (!markets?.[name]) missing(`markets.${name}`);
  }
  for (const name of ["tUSTRY", "tUSDC"] as const) {
    if (!assets?.[name]?.issuer) missing(`assets.${name}.issuer`);
    if (!assets[name].sacId) missing(`assets.${name}.sacId`);
  }
  const cetes = etherfuseSandbox?.assets?.CETES?.sacId;
  if (!cetes) missing("etherfuseSandbox.assets.CETES.sacId");
  for (const name of ["market", "publishedValue"] as const) {
    if (mirror && !mirror[name]) missing(`mirror.${name}`);
  }
  for (const name of ["contract", "asset"] as const) {
    if (collateralPrice && !collateralPrice[name]) missing(`collateralPrice.${name}`);
  }
  return { networkPassphrase, rpcUrl, horizonUrl, assets, cetes, ...contracts, markets: [markets.guard, markets.naive],
    mirror, collateralPrice, desk };
}

export const assetNames = ["tUSTRY", "CETES", "XLM"] as const;

export function namedAsset(ids: Pick<Deployment, "assets" | "cetes">, name?: string): Asset | undefined {
  if (name === "tUSTRY") return ["Stellar", ids.assets.tUSTRY.sacId];
  if (name === "CETES") return ["Stellar", ids.cetes];
  if (name === "XLM") return ["Other", "XLM"];
}

function load<R extends string>(roles: readonly R[]) {
  try {
    const raw = JSON.parse(readFileSync(new URL("../../.keys/testnet.json", import.meta.url), "utf8"));
    return Object.fromEntries(roles.map(role => [role, Keypair.fromSecret(raw[role])])) as Record<R, Keypair>;
  } catch {
    throw new SetupError(`Run testnet bootstrap. Expected ${roles.join(", ")} in .keys/testnet.json`);
  }
}

export const keys = () => load(["agent", "marketMaker", "attester"]);
// The watcher runs without these. Only the demo operator signs with them.
export const operatorKeys = () => load(["agent", "marketMaker", "attester", "trader", "navPublisher", "navPublisher2"]);

function integer(name: string, fallback: number, min = 0) {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(n) || n < min) throw new SetupError("Invalid " + name);
  return n;
}

export function settings() {
  return {
    window: integer("AGENT_WINDOW_SECS", 300, 1),
    move: integer("AGENT_MOVE_BPS", 250),
    volume: BigInt(integer("AGENT_MIN_VOLUME_USD", 1000)) * 10n ** 14n,
    accounts: integer("AGENT_MAX_ACCOUNTS", 2),
    tolerance: integer("AGENT_SNAPSHOT_BPS", 50),
    spread: BigInt(integer("AGENT_SPREAD_BPS", 5, -9999)),
    maxBond: BigInt(integer("AGENT_MAX_BOND", 400_000_000)),
  };
}
