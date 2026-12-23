import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import type { Transaction } from "../attack/record.js";
import type { BlendDeployment } from "../blend/chain.js";
import { network } from "../testnet.js";
import type { Comparing } from "./config.js";

export const pools = ["market", "value", "both"] as const;
export type PoolName = typeof pools[number];
export type DeskDeployment = {
  note: string; network: string; rpcUrl: string; salt: string; admin: string; complete: boolean;
  desk: string;
  tokens: { dUSTRY: string; dUSD: string };
  // writer: the only account that can write mirrors of our own. Unset if both were given.
  mirrors: { market: string; value: string; writer?: string };
  feeds: { feedA: string; feedB: string; valueFeed: string };
  guards: { market: string; both: string };
  // What the both pool reads: its guard, or a contract that reads it.
  comparing: Comparing; bothOracle: string;
  pools: Partial<Record<PoolName, string>>;
  blend: BlendDeployment;
  setup: Transaction[];
};

// DESK_STATE is the absolute path of another state file, for a trial. Its run records go next to it.
const trial = process.env.DESK_STATE;
const root = new URL("../../../", import.meta.url);
const file = trial ? pathToFileURL(trial) : new URL("deployments/desk-testnet.json", root);
const keyFile = new URL(`.keys/desk${trial ? "-trial" : ""}.json`, root);
export const recordUrl = (name: string) => new URL(name, trial ? file : new URL("runs/", root));

function readJson<T>(url: URL): T | undefined {
  try {
    return JSON.parse(readFileSync(url, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export const readDesk = () => readJson<DeskDeployment>(file);
export function saveDesk(d: DeskDeployment) {
  const temp = new URL(`desk-${process.pid}.tmp`, file);
  writeFileSync(temp, JSON.stringify(d, null, 2) + "\n");
  renameSync(temp, file);
}

// An account of its own. The public keeper runs with those in .keys/testnet.json. A fresh desk gets a new one and
// so new tokens: what visitors claimed from an older desk must not count against the new pools' supply cap.
export function deskAdmin(fresh = false) {
  const saved = readJson<{ deskAdmin: string }>(keyFile);
  if (saved && !fresh) return Keypair.fromSecret(saved.deskAdmin);
  if (saved) renameSync(keyFile, new URL(`desk-old-${Date.now()}.json`, keyFile));
  const key = Keypair.random();
  mkdirSync(new URL(".", keyFile), { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, JSON.stringify({ deskAdmin: key.secret() }), { mode: 0o600, flag: "wx" });
  return key;
}

export const place = { network: network.networkPassphrase, rpcUrl: network.rpcUrl };
