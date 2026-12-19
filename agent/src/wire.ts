import { createHash } from "node:crypto";
import { nativeToScVal as sc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Finding, Price, Snapshot } from "./detect.js";

export type Asset = ["Other" | "Stellar", string];
export type Kind = Finding["kind"];
export type Claim = { kind: Kind; hash: string };

export const symbol = (s: string) => sc(s, { type: "symbol" });
export const address = (s: string) => sc(s, { type: "address" });
export const u64 = (n: bigint) => sc(n, { type: "u64" });
export const i128 = (n: bigint) => sc(n, { type: "i128" });
export const variant = (tag: string, ...rest: xdr.ScVal[]) => sc([symbol(tag), ...rest]);

export function asset([tag, value]: Asset) {
  return variant(tag, tag === "Other" ? symbol(value) : address(value));
}

export function snapshot(s: Snapshot) {
  return sc(s, { type: {
    volume_24h_usd: ["symbol", "i128"], depth_usd: ["symbol", "i128"],
    trades_24h: ["symbol", "u32"], unique_traders_24h: ["symbol", "u32"], ts: ["symbol", "u64"],
  } });
}

export function price(p: Price) {
  return sc(p, { type: { price: ["symbol", "i128"], timestamp: ["symbol", "u64"] } });
}

export function claim({ kind, hash }: Claim) {
  if (kind === "LiveStateMismatch") return variant(kind);
  return variant("Evidence", sc({
    kind, evidence_hash: Buffer.from(hash, "hex"), uri: "evidence:" + hash,
  }, { type: {
    kind: ["symbol", "symbol"], evidence_hash: ["symbol", "bytes"], uri: ["symbol", "string"],
  } }));
}

export function commitment(a: Asset, c: Claim, salt: Uint8Array, challenger: string) {
  return createHash("sha256").update(asset(a).toXdr()).update(claim(c).toXdr())
    .update(salt).update(address(challenger).toXdr()).digest();
}

// The signed Soroban auth tree binds the token transfer amount even if
// escalation changes between the required_bond read and ledger inclusion.
export function checkTransfer(auth: xdr.SorobanAuthorizationEntry[], quoted: bigint) {
  const calls = auth.flatMap(entry => entry.rootInvocation.subInvocations);
  const fn = calls[0]?.function;
  if (calls.length !== 1 || fn?.type !== "sorobanAuthorizedFunctionTypeContractFn" ||
      fn.contractFn.functionName.toString() !== "transfer" ||
      scValToNative(fn.contractFn.args[2]) !== quoted) {
    throw new Error("Bond authorization differs from quote");
  }
}
