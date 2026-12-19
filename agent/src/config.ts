import { readFileSync } from "node:fs";
import { Keypair, Networks } from "@stellar/stellar-sdk";

type Token = { issuer: string; sacId: string };
const contractNames = ["guard", "challenge", "predictionMarket", "sdexFeed", "secondaryFeed"] as const;
type Contracts = Record<typeof contractNames[number], string>;
type Network = {
  networkPassphrase: string; rpcUrl: string; horizonUrl: string;
  assets: { tUSTRY: Token; tUSDC: Token };
};
export type Deployment = Network & Contracts & {
  markets: (number | string | { id: number | string })[];
};
export class SetupError extends Error {}

export function deployment(file = new URL("../../deployments/testnet.json", import.meta.url)): Deployment {
  let data: Network & { contracts: Contracts; markets: { guard: string; naive: string } };
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new SetupError("Run testnet bootstrap and contract deployment to create deployments/testnet.json");
  }
  function missing(name: string): never {
    throw new SetupError(`Missing deployments/testnet.json entry ${name}. Run the testnet contract deployment step.`);
  }
  const { networkPassphrase, rpcUrl, horizonUrl, contracts, markets, assets } = data;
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
  return { networkPassphrase, rpcUrl, horizonUrl, assets, ...contracts, markets: [markets.guard, markets.naive] };
}

export function keys() {
  try {
    const raw = JSON.parse(readFileSync(new URL("../../.keys/testnet.json", import.meta.url), "utf8"));
    return {
      agent: Keypair.fromSecret(raw.agent),
      marketMaker: Keypair.fromSecret(raw.marketMaker),
      attester: Keypair.fromSecret(raw.attester),
    };
  } catch {
    throw new SetupError("Run testnet bootstrap. Expected agent, marketMaker and attester in .keys/testnet.json");
  }
}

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
