import { Contract, scValToNative as native, xdr, type Keypair } from "@stellar/stellar-sdk";
import { address, i128, u64, variant } from "../attack/testnet.js";
import { assetScVal } from "../deploy/guardConfig.js";
import { codeHash, server } from "../deploy/rpc.js";
import type { BlendClient } from "./chain.js";
import { configDifferences } from "./navPlan.js";

export const stellarAsset = (id: string) => assetScVal({ tag: "Stellar", values: [id] });

async function stored(guard: string, name: "Config" | "Nav", asset: xdr.ScVal) {
  const { entries: [entry] } = await server.getLedgerEntries(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Contract(guard).address().toScAddress(), key: variant(name, asset),
    durability: xdr.ContractDataDurability.persistent,
  })));
  if (entry?.val.type === "contractData") return entry.val.contractData.val;
}
export const guardConfig = (guard: string, asset: xdr.ScVal) => stored(guard, "Config", asset);
export async function acceptedNav(guard: string, asset: xdr.ScVal) {
  const value = await stored(guard, "Nav", asset);
  return value && (native(value) as { price: bigint }).price;
}

// CETES is the loan asset. Its NAV must be the same in both guards, so that its price is too.
export async function copyCetesNav(c: Pick<BlendClient, "call">, publisher: Keypair,
  { from, to, cetes, ts }: { from: string; to: string; cetes: xdr.ScVal; ts: bigint }) {
  const [price, current] = await Promise.all([acceptedNav(from, cetes), acceptedNav(to, cetes)]);
  if (!price) throw new Error("The deployed guard has no CETES NAV");
  if (current !== price) {
    await c.call("guard without NAV publish_nav CETES", publisher, to, "publish_nav",
      cetes, address(publisher.publicKey()), i128(price), u64(ts));
  }
}

// Admin, guardian, delay and whether setup is finalized, from the contract's instance storage.
export async function guardRoles(guard: string) {
  const { entries: [entry] } = await server.getLedgerEntries(new Contract(guard).getFootprint());
  const value = entry?.val.type === "contractData" && entry.val.contractData.val;
  if (!value || value.type !== "scvContractInstance") throw new Error("Missing guard instance " + guard);
  const fields = new Map(value.instance.storage?.map(e => [(native(e.key) as unknown[])[0], native(e.val)]));
  return {
    admin: fields.get("Admin") as string, guardian: fields.get("Guardian") as string,
    delay: fields.get("Delay") as bigint, finalized: fields.get("Finalized") === true,
  };
}

// The comparison only isolates the NAV while the two guards are otherwise the same.
export async function compareGuards(withNav: string, without: string, assets: { tUSTRY: string; CETES: string }) {
  const [hashes, roles, tUSTRY, CETES] = await Promise.all([
    Promise.all([withNav, without].map(codeHash)), Promise.all([withNav, without].map(guardRoles)),
    Promise.all([withNav, without].map(id => guardConfig(id, stellarAsset(assets.tUSTRY)))),
    Promise.all([withNav, without].map(id => guardConfig(id, stellarAsset(assets.CETES)))),
  ]);
  if (!tUSTRY[0] || !tUSTRY[1] || !CETES[0] || !CETES[1]) throw new Error("A guard has no settings. Run blend -- nav-setup");
  const differences = { tUSTRY: configDifferences(tUSTRY[0], tUSTRY[1]), CETES: configDifferences(CETES[0], CETES[1]) };
  const same = (values: object[]) => new Set(values.map(v => JSON.stringify(v, (_, x) => typeof x === "bigint" ? String(x) : x))).size === 1;
  const settings = native(tUSTRY[1]) as { nav?: unknown; schedule: {
    always_open: boolean; weekday_mask: number; open_minute: number; close_minute: number;
  }; thresholds: { min_volume_24h_usd: bigint; min_trades_24h: number } };
  if (hashes[0] === undefined || hashes[0] !== hashes[1] || !same(roles) || settings.nav != null ||
    differences.tUSTRY.join() !== "nav" || differences.CETES.length) {
    throw new Error("The two guards differ in more than the tUSTRY NAV: " + JSON.stringify(differences));
  }
  return { wasmHash: hashes[0], differences, withNav: native(tUSTRY[0]) as object, withoutNav: settings };
}
