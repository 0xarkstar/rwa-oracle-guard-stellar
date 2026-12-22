import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Asset, Horizon, Keypair, Networks, NotFoundError } from "@stellar/stellar-sdk";

export const roles = [
  "issuer", "distributor", "navPublisher", "attester", "marketMaker", "trader", "agent",
] as const;
export type Role = typeof roles[number];
export type Keys = Record<Role, Keypair>;

export const network = {
  networkPassphrase: Networks.TESTNET,
  horizonUrl: "https://horizon-testnet.stellar.org",
  rpcUrl: "https://soroban-testnet.stellar.org",
};
export const deploymentFile = new URL("../../deployments/testnet.json", import.meta.url);
export const keyFile = new URL("../../.keys/testnet.json", import.meta.url);

// Only the original seven roles participate in the demo token setup.
export const newRoles = ["navPublisher2", "guardian"] as const;
export const deployRoles = ["admin", ...newRoles] as const;
export const keyRoles = [...roles, ...deployRoles] as const;
export type KeyRole = typeof keyRoles[number];

// Accounts used only by the Blend pools. The deployment check in loadKeys does not know them.
export const blendRoles = ["blendAdmin", "blendLender", "blendAttacker", "blendAttacker2", "blendBorrower"] as const;
export type BlendRole = typeof blendRoles[number];

function addRoles<T extends Record<string, string>>(secrets: T, missing: readonly string[]): T {
  const added = Object.fromEntries(missing.map(role => [role, Keypair.random().secret()]));
  const upgraded = { ...secrets, ...added };
  const temp = new URL(`testnet-${process.pid}.tmp`, keyFile);
  writeFileSync(temp, JSON.stringify(upgraded), { mode: 0o600, flag: "wx" });
  renameSync(temp, keyFile);
  return upgraded;
}

export function loadBlendKeys(create = false): Record<BlendRole, Keypair> {
  let secrets: Record<string, string> = JSON.parse(readFileSync(keyFile, "utf8"));
  const missing = blendRoles.filter(role => !Object.hasOwn(secrets, role));
  if (missing.length && !create) throw new Error("Run blend -- setup first");
  if (missing.length) secrets = addRoles(secrets, missing);
  return Object.fromEntries(blendRoles.map(role => [role, Keypair.fromSecret(secrets[role])])) as Record<BlendRole, Keypair>;
}

export function loadKeys(create = true, upgrade = create): Record<KeyRole, Keypair> {
  let secrets: Record<KeyRole, string>;
  try {
    secrets = JSON.parse(readFileSync(keyFile, "utf8"));
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    secrets = Object.fromEntries(keyRoles.map(role => [role, Keypair.random().secret()])) as Record<KeyRole, string>;
    mkdirSync(new URL(".", keyFile), { recursive: true, mode: 0o700 });
    writeFileSync(keyFile, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
  }
  const missing = (create ? deployRoles : newRoles).filter(role => !Object.hasOwn(secrets, role));
  if (upgrade && missing.length) secrets = addRoles(secrets, missing);
  return Object.fromEntries(keyRoles.map(role => [role, Keypair.fromSecret(secrets[role])])) as Record<KeyRole, Keypair>;
}

export async function fundedAccount(horizon: Horizon.Server, id: string) {
  try {
    return await horizon.loadAccount(id);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
  }
  const response = await fetch("https://friendbot.stellar.org/?addr=" + id);
  if (!response.ok) throw new Error("Friendbot HTTP " + response.status);
  return horizon.loadAccount(id);
}

export function demoAssets(issuer: string) {
  return { tUSTRY: new Asset("tUSTRY", issuer), tUSDC: new Asset("tUSDC", issuer) };
}

export const labels = {
  tUSTRY: "Mock tokenised US Treasury fund",
  tUSDC: "Mock US dollar",
};

export function deployment(keys: Keys & Partial<Record<KeyRole, Keypair>>, status: "prepared" | "deployed") {
  const issuer = keys.issuer.publicKey();
  const assets = demoAssets(issuer);
  const describe = (code: keyof typeof assets) => ({
    code, issuer, sacId: assets[code].contractId(network.networkPassphrase),
    description: labels[code], mock: true,
  });
  return {
    ...network, status,
    publicKeys: Object.fromEntries(keyRoles.filter(role => keys[role]).map(role => [role, keys[role]!.publicKey()])),
    assets: { tUSTRY: describe("tUSTRY"), tUSDC: describe("tUSDC") },
    externalOracles: {
      reflectorCex: {
        contractId: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
        standard: "SEP-40", decimals: 14, periodSecs: 300,
      },
      reflectorFx: {
        contractId: "CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W",
        feeds: ["MXN"],
      },
      redStone: {
        contractId: "CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3",
        decimals: 8, feeds: ["CETES", "XLM", "USDC"],
      },
      chainlink: {
        contractId: "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4",
        feed: "BTC/USD", dataId: "01a0b4d920000332000000000000000000000000000000000000000000000000",
      },
    },
    etherfuseSandbox: {
      issuer: "GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4",
      homeDomain: "sand.etherfuse.com",
      assets: {
        USTRY: { sacId: "CCUGMX7HX6CH6T4XNPALQ7HCVU37RLUNHAYNSAIALTPFHFQVIRIHALBC" },
        CETES: { sacId: "CC72F57YTPX76HAA64JQOEGHQAPSADQWSY5DWVBR66JINPFDLNCQYHIC" },
      },
      cetesXlmPoolId: "a3d84694243b4202b1c571dd96be9043497ec7688315b4307d5deecd10fccae3",
    },
  };
}
