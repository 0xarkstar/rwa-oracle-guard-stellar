import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  Contract, Horizon, nativeToScVal as sc, Operation, scValToNative as native,
  TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";
import { seedTrades } from "../setup.js";
import { assetScVal } from "../deploy/guardConfig.js";
import { loadDeployment, type Deployment } from "../deploy/plan.js";
import { read, server, writer } from "../deploy/rpc.js";
import { txOptions } from "../setup.js";
import { submit } from "../submit.js";
import { demoAssets, deployment, loadKeys, network, type KeyRole } from "../testnet.js";
import { minutes, shortAge } from "./plan.js";
import type { Run } from "./record.js";

export const u64 = (n: string | number | bigint) => xdr.ScVal.scvU64(BigInt(n));
export const u32 = (n: number) => xdr.ScVal.scvU32(n);
export const i128 = (n: bigint) => sc(n, { type: "i128" });
export const address = (s: string) => sc(s, { type: "address" });
export const bool = (value: boolean) => xdr.ScVal.scvBool(value);
export const variant = (tag: string, ...args: xdr.ScVal[]) =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(tag), ...args]);

export function priceArg(p: { price: bigint; timestamp: bigint }) {
  return sc(p, { type: { price: ["symbol", "i128"], timestamp: ["symbol", "u64"] } });
}

export function snapshotArg(s: {
  volume_24h_usd: bigint; trades_24h: number; unique_traders_24h: number; depth_usd: bigint; ts: bigint;
}) {
  return sc(s, { type: {
    volume_24h_usd: ["symbol", "i128"], trades_24h: ["symbol", "u32"],
    unique_traders_24h: ["symbol", "u32"], depth_usd: ["symbol", "i128"],
    ts: ["symbol", "u64"],
  } });
}

export async function now() {
  return Number((await server.getLatestLedger()).closeTime);
}

export async function until(ts: number) {
  for (let left = ts - await now(); left > 0; left = ts - await now()) {
    await wait(Math.min(30000, left * 1000));
  }
}

export function freshMarkets(record: Run) {
  const root = new URL("../../../", import.meta.url);
  const dir = "contracts/target/stellar";
  const args = ["--prefix", "scripts", "run", "deploy", "--", "--markets", "--expiry-mins", String(minutes)];
  if (existsSync(new URL(dir + "/guard.wasm", root))) args.push("--wasm-dir", dir);
  const out = execFileSync("npm", args, { cwd: fileURLToPath(root), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  for (const [, step, hash] of out.matchAll(/^(.+) transaction ([a-f0-9]{64})$/gm)) {
    record.transactions.push({ step, hash });
  }
  const { markets, consumers, pending } = loadDeployment();
  if (pending || !markets || !consumers?.perpLite || !consumers.perpMarkets || !consumers.optionLite ||
    !consumers.optionSeries || markets.expiryTs !== consumers.optionSeries.expiryTs) throw new Error("Incomplete pair");
  record.markets = markets;
  record.consumers = consumers;
  return {
    markets, perp: consumers.perpLite, options: consumers.optionLite,
    perps: consumers.perpMarkets, series: consumers.optionSeries,
  };
}

export type ChallengeWindows = {
  reveal_min_ledgers: number; reveal_max_secs: bigint; dispute_window_secs: bigint;
  max_caution_secs: bigint; resolve_timeout_secs: bigint;
};

export function connect(record: Run, d: Deployment, readOnly = false) {
  const keys = readOnly ? undefined : loadKeys(false);
  const local = keys ? deployment(keys, "deployed") : undefined;
  if (d.pending || !d.contracts || d.rpcUrl !== network.rpcUrl || d.horizonUrl !== network.horizonUrl ||
    (local && (Object.entries(local.publicKeys).some(([role, key]) => d.publicKeys[role] !== key) ||
      local.assets.tUSTRY.sacId !== d.assets.tUSTRY.sacId || local.assets.tUSDC.sacId !== d.assets.tUSDC.sacId))) {
    throw new Error("Testnet configuration mismatch");
  }
  const ids = d.contracts;
  const pub = d.publicKeys;
  const asset = assetScVal({ tag: "Stellar", values: [record.asset] });
  const horizon = new Horizon.Server(network.horizonUrl);
  const pair = demoAssets(pub.issuer);
  const lastNavTs = new Map<string, bigint>();

  function step(label: string) {
    record.step = label;
    console.log(label);
  }
  function signers() {
    if (!keys) throw new Error("Read-only replay cannot sign transactions");
    return keys;
  }
  function query(id: string, method: string, ...args: xdr.ScVal[]) {
    return read(pub.agent, id, method, ...args);
  }
  async function send(label: string, role: KeyRole, op: xdr.Operation | xdr.Operation[]) {
    const key = signers()[role];
    step(label);
    const pending: NonNullable<Deployment["pending"]> = { contracts: {}, completed: [] };
    const write = writer(pending, () => {
      if (pending.transaction && !record.transactions.some(t =>
        t.step === label && t.hash === pending.transaction!.hash)) {
        record.transactions.push({ step: label, hash: pending.transaction.hash });
      }
    });
    return write(key, op, label);
  }
  function call(label: string, role: KeyRole, id: string, method: string, ...args: xdr.ScVal[]) {
    return send(label, role, new Contract(id).call(method, ...args));
  }
  async function storage(name: string, extra: xdr.ScVal[] = []) {
    const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: new Contract(ids.guard).address().toScAddress(), key: variant(name, asset, ...extra),
      durability: xdr.ContractDataDurability.persistent,
    }));
    const { entries: [entry] } = await server.getLedgerEntries(key);
    if (entry?.val.type === "contractData") return entry.val.contractData.val;
  }
  async function horizonNow() {
    return Math.floor(Date.parse((await horizon.root()).history_latest_ledger_closed_at) / 1000);
  }
  async function waitHorizon(closeTime: number) {
    while (await horizonNow() < closeTime) await wait(1500);
  }
  async function pump(label = "thin-pump", buyer = signers().trader, price = pumpPrice) {
    const key = signers();
    step(label);
    const { tUSTRY: selling, tUSDC: buying } = pair;
    const offers = await horizon.offers().forAccount(pub.marketMaker).limit(200).call();
    const asks = offers.records.filter(o => o.selling.asset_code === selling.code && o.buying.asset_code === buying.code &&
      o.selling.asset_issuer === pub.issuer && o.buying.asset_issuer === pub.issuer);
    const operations = pumpOperations(asks, buyer.publicKey(), pub.issuer, price);
    const builder = new TransactionBuilder(await server.getAccount(pub.marketMaker), txOptions);
    for (const op of operations) builder.addOperation(op);
    const tx = builder.setTimeout(180).build();
    tx.sign(key.marketMaker, buyer);
    const hash = Buffer.from(tx.hash()).toString("hex");
    record.transactions.push({ step: label, hash });
    await submit(server, tx, label);
    await waitHorizon(await now());
  }
  async function seed(label = "setup renew demo trades") {
    const key = signers();
    step(label);
    const builder = new TransactionBuilder(await server.getAccount(pub.trader), txOptions);
    for (const op of seedTrades(pub.issuer, pub.trader)) builder.addOperation(op);
    const tx = builder.setTimeout(180).build();
    tx.sign(key.trader);
    const hash = Buffer.from(tx.hash()).toString("hex");
    record.transactions.push({ step: label, hash });
    await submit(server, tx, label);
    await waitHorizon(await now());
  }
  async function challenges() {
    const { entries: [entry] } = await server.getLedgerEntries(new Contract(ids.challenge).getFootprint());
    const value = entry?.val.type === "contractData" && entry.val.contractData.val;
    if (!value || value.type !== "scvContractInstance") throw new Error("Missing challenge instance");
    const fields = new Map(value.instance.storage?.map(e =>
      [(native(e.key) as unknown[])[0], native(e.val)]));
    const windows = fields.get("Config") as ChallengeWindows | undefined;
    if (!windows) throw new Error("Challenge contract is not initialized");
    return { windows, last: BigInt(fields.get("LastId") ?? 0) };
  }
  async function acceptedNav() {
    const value = await storage("Nav");
    return value ? native(value) as { price: bigint; timestamp: bigint; low?: bigint; high?: bigint } : undefined;
  }
  return {
    step, keys, pub, pair, ids, horizon, asset, send, call, query, storage, pump, seed, record,
    now, until, horizonNow, waitHorizon, challenges, acceptedNav, lastNavTs,
  };
}
export type Chain = ReturnType<typeof connect>;

// Keep both maker levels alive and restore their exact quotes in the same transaction.
type Ask = Pick<Horizon.ServerApi.OfferRecord, "amount" | "id" | "price_r">;
const pumpPrice = { n: 6, d: 5 };
export function pumpOperations(asks: Ask[], trader: string, issuer: string, pumped = pumpPrice) {
  if (!asks.length || asks.some(a => Number(a.amount) <= 0.1)) throw new Error("Need funded demo asks");
  const { tUSTRY: selling, tUSDC: buying } = demoAssets(issuer);
  const quote = (a: Ask, price: { n: number; d: number }) => Operation.manageSellOffer({
    selling, buying, offerId: String(a.id), amount: a.amount, price,
  });
  return [
    ...asks.map(a => quote(a, pumped)),
    Operation.pathPaymentStrictReceive({
      source: trader, destination: trader, sendAsset: buying, sendMax: String(pumped.n / pumped.d / 10), destAsset: selling, destAmount: "0.1",
    }),
    ...asks.map(a => quote(a, a.price_r)),
  ];
}

// Retain the original XDR, including every nested enum, optional value and numeric width.
export function shortConfig(config: xdr.ScVal) {
  function replace(value: xdr.ScVal, path: string[]): xdr.ScVal {
    if (!path.length) return u64(shortAge);
    if (value.type !== "scvMap" || !value.map?.some(e => native(e.key) === path[0])) throw new Error("Missing NAV age");
    return xdr.ScVal.scvMap(value.map.map(e => native(e.key) !== path[0] ? e :
      new xdr.ScMapEntry({ key: e.key, val: replace(e.val, path.slice(1)) })));
  }
  return replace(config, ["nav", "max_age_secs"]);
}

export async function configure(c: Chain, config: xdr.ScVal, label: string) {
  const action = variant("Configure", c.asset);
  const proposal = async () => c.query(c.ids.guard, "proposal", action) as Promise<{ eta: bigint } | null | undefined>;
  await c.call(label + " set_asset", "admin", c.ids.guard, "set_asset", c.asset, config);
  const queued = await proposal();
  if (!queued) throw new Error("Missing proposal");
  await until(Number(queued.eta));
  await c.call(label + " execute", "agent", c.ids.guard, "execute", action);
  if ((await c.storage("Config"))?.toXdr("base64") !== config.toXdr("base64")) throw new Error("Config mismatch");
}
