import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { Horizon, Keypair, Networks, NotFoundError, StrKey } from "@stellar/stellar-sdk";

export const network = "stellar:testnet";
export class SetupError extends Error {}

export type Deployment = {
  guard: string; tUSTRY: string; tUSDC: string; distributor: string; CETES?: string;
};

export function deployment(file = new URL("../../deployments/testnet.json", import.meta.url)) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new SetupError("Run testnet bootstrap and deployment to create deployments/testnet.json");
  }
  if (data?.networkPassphrase !== Networks.TESTNET) throw new SetupError("Expected Stellar testnet");
  const ids: Deployment = {
    guard: data.contracts?.guard ?? data.guard,
    tUSTRY: data.assets?.tUSTRY?.sacId,
    tUSDC: data.assets?.tUSDC?.sacId,
    distributor: data.publicKeys?.distributor,
    CETES: data.etherfuseSandbox?.assets?.CETES?.sacId,
  };
  for (const key of ["guard", "tUSTRY", "tUSDC", "distributor"] as const) {
    const value = ids[key];
    if (!value || !(key === "distributor" ? StrKey.isValidEd25519PublicKey(value) : StrKey.isValidContract(value))) {
      throw new SetupError("Missing or invalid " + key + " in deployments/testnet.json. Run testnet deployment.");
    }
  }
  return ids;
}

export function loadKey(role: "agent" | "facilitator", file = new URL("../../.keys/testnet.json", import.meta.url)) {
  try {
    const keys = JSON.parse(readFileSync(file, "utf8"));
    if (role === "facilitator" && !Object.hasOwn(keys, role)) {
      Keypair.fromSecret(keys.agent);
      keys.facilitator = Keypair.random().secret();
      const temp = new URL(`testnet-x402-${process.pid}.tmp`, file);
      writeFileSync(temp, JSON.stringify(keys), { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    }
    return Keypair.fromSecret(keys[role]);
  } catch {
    throw new SetupError("Check .keys/testnet.json and testnet bootstrap for role " + role);
  }
}

export async function fundedFacilitator() {
  const key = loadKey("facilitator");
  const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
  try {
    await horizon.loadAccount(key.publicKey());
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw new SetupError("Facilitator account lookup failed");
    const response = await fetch("https://friendbot.stellar.org/?addr=" + key.publicKey());
    if (!response.ok) throw new SetupError("Facilitator funding failed. Friendbot HTTP " + response.status);
  }
  return key;
}
