import { setTimeout as wait } from "node:timers/promises";
import { Asset as Token, Horizon, Networks, Operation, TransactionBuilder, type Keypair } from "@stellar/stellar-sdk";
import { submit, SubmitError, type AssetConfig, type Client } from "./client.js";
import type { operatorKeys } from "./config.js";
import type { Price } from "./detect.js";
import { readMarket } from "./market.js";
import { scheduledNav } from "./schedule.js";
import type { Journal } from "./state.js";
import type { Asset } from "./wire.js";

// Runs this project's own demo accounts on testnet: two mock NAV publishers, a
// market maker and a trader. It is not part of the watcher and not organic activity.
type Keys = ReturnType<typeof operatorKeys>;
type NavLimits = Pick<NonNullable<AssetConfig["nav"]>, "expected_daily_accrual_bps" | "jump_tolerance_bps">;

const day = 86_400n;
const minXlm = 1000;
// Renew trades while the current ones still count for this long.
const tradeMarginSecs = 3 * 3600;
// Longer than the 180-second transaction time bound plus Horizon ingestion.
const tradeCooldownSecs = 600;
const issuerPollSecs = 3600;
const minStepBps = 5n;
const issuerUrl = "https://api.etherfuse.com/lookup/bonds/cost/CETES7CKqqKQizuSN6iWQwmTeFRjbJR6Vw2XRKfEDR8f";

export function accrued({ price, timestamp }: Price, dailyBps: number, now: bigint) {
  return price + price * BigInt(dailyBps) * (now - timestamp) / (10_000n * day);
}

// Keeps a NAV inside the guard's own bound against both of its checkpoints.
export function boundedNav(target: bigint, { anchor, latest }: { anchor: Price; latest: Price }, limits: NavLimits, now: bigint) {
  const rate = (p: Price) => BigInt(limits.expected_daily_accrual_bps) * (now - p.timestamp) + BigInt(limits.jump_tolerance_bps) * day;
  const move = (p: Price) => p.price * rate(p) / (10_000n * day);
  const low = [anchor, latest].map(p => p.price - move(p)).reduce((a, b) => a > b ? a : b);
  const high = [anchor, latest].map(p => p.price + move(p)).reduce((a, b) => a < b ? a : b);
  return target < low ? low : target > high ? high : target;
}

// Etherfuse issues CETES and publishes its cost in MXN.
export async function issuerNav() {
  const response = await fetch(issuerUrl, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Issuer price HTTP " + response.status);
  const { bond_symbol, currency, bond_cost_in_fiat } = await response.json() as Record<string, unknown>;
  const match = typeof bond_cost_in_fiat === "string" && /^(\d{1,6})(?:\.(\d{1,14}))?$/.exec(bond_cost_in_fiat);
  if (bond_symbol !== "CETES" || currency !== "MXN" || !match) throw new Error("Unexpected issuer price");
  const price = BigInt(match[1]) * 10n ** 14n + BigInt((match[2] ?? "").padEnd(14, "0"));
  if (price <= 0n) throw new Error("Unexpected issuer price");
  return price;
}

// The guard itself halts at this distance between the market and the NAV.
function near(price: bigint, reference: bigint, limitBps: number) {
  const gap = price > reference ? price - reference : reference - price;
  return gap * 10_000n <= reference * BigInt(limitBps);
}

// A price needs the support of the accepted NAV or of the guard's market sources.
async function plausible(client: Client, asset: Asset, price: bigint, nav: Price, limitBps: number) {
  if (near(price, nav.price, limitBps)) return true;
  const { median, nav_usd } = await client.evaluate(asset);
  // nav_usd / nav.price is the guard's own rate from the NAV quote to USD.
  return median !== null && nav_usd !== null && near(price * nav_usd / nav.price, median, limitBps);
}

function recent(journal: Journal, action: string, secs: number, results?: string[]) {
  return journal.events.some(e => e.role === "operator" && e.action === action &&
    Date.now() - Date.parse(e.ts) < secs * 1000 && (!results || results.includes(e.result)));
}

// Returns false when a step failed. A failure never reaches the watcher's pass.
export async function operate(client: Client, journal: Journal, keys: Keys) {
  let ok = true;
  async function step(action: string, task: () => Promise<void>, asset?: Asset) {
    try {
      await task();
    } catch {
      ok = false;
      journal.log({ role: "operator", action, asset: asset ?? null }, "error");
    }
  }
  const { assets, cetes } = client.ids;
  const horizon = new Horizon.Server(client.ids.horizonUrl);

  for (const key of Object.values(keys)) {
    await step("check_xlm", () => topUp(horizon, journal, key.publicKey()));
  }
  const tUSTRY: Asset = ["Stellar", assets.tUSTRY.sacId];
  await step("check_trades", () => renewTrades(client, horizon, journal, keys, tUSTRY), tUSTRY);
  await step("check_nav", () => renewScheduledNav(client, journal, keys, tUSTRY), tUSTRY);
  const CETES: Asset = ["Stellar", cetes];
  await step("check_nav", () => renewIssuerNav(client, journal, keys, CETES), CETES);
  return ok;
}

async function topUp(horizon: Horizon.Server, journal: Journal, account: string) {
  const { balances } = await horizon.loadAccount(account);
  if (Number(balances.find(b => b.asset_type === "native")?.balance) >= minXlm) return;
  const response = await fetch("https://friendbot.stellar.org/?addr=" + account);
  if (!response.ok) throw new Error("Friendbot HTTP " + response.status);
  journal.log({ role: "operator", action: "friendbot", observed: account });
}

async function readNav(client: Client, asset: Asset) {
  const { config: { nav: limits, thresholds }, nav, navBounds } = await client.inputs(asset);
  if (!nav || !limits) throw new Error("Missing NAV");
  const now = BigInt((await client.server.getLatestLedger()).closeTime);
  // Renew after three quarters of the age limit.
  const due = (now - nav.timestamp) * 4n >= limits.max_age_secs * 3n;
  return { limits, thresholds, nav, navBounds, now, due };
}

async function publishNav(client: Client, journal: Journal, keys: Keys, asset: Asset, publishers: string[], nav: Price) {
  for (const publisher of [keys.navPublisher, keys.navPublisher2].filter(k => publishers.includes(k.publicKey()))) {
    await journal.send({ role: "operator", action: "publish_nav", asset, observed: String(nav.price) },
      () => client.publish_nav(asset, nav, publisher));
  }
}

// Votes the project's own schedule even when the guard has accepted something else.
async function renewScheduledNav(client: Client, journal: Journal, keys: Keys, asset: Asset) {
  const { limits, nav, now, due } = await readNav(client, asset);
  const price = scheduledNav(now);
  if (!near(nav.price, price, limits.nav_agree_bps) && !recent(journal, "compare_nav", issuerPollSecs)) {
    journal.log({ role: "operator", action: "compare_nav", asset, observed: String(nav.price) }, "disagrees");
  }
  if (due) await publishNav(client, journal, keys, asset, limits.publishers, { price, timestamp: now });
}

async function renewIssuerNav(client: Client, journal: Journal, keys: Keys, asset: Asset) {
  const { limits, thresholds, nav, navBounds, now, due } = await readNav(client, asset);
  let target = accrued(nav, limits.expected_daily_accrual_bps, now);
  let follow = false;
  if (due || !recent(journal, "read_issuer_nav", issuerPollSecs)) {
    try {
      const price = await issuerNav();
      follow = await plausible(client, asset, price, nav, thresholds.nav_dev_halt_bps);
      if (follow) target = price;
      journal.log({ role: "operator", action: "read_issuer_nav", asset, observed: String(price) }, follow ? "ok" : "implausible");
    } catch (error) {
      journal.log({ role: "operator", action: "read_issuer_nav", asset }, "error");
      if (!due) throw error;
    }
  }
  if (!due && !follow) return;
  const price = boundedNav(target, await navBounds(now), limits, now);
  const move = price > nav.price ? price - nav.price : nav.price - price;
  if (!due && move * 10_000n < nav.price * minStepBps) return;
  await publishNav(client, journal, keys, asset, limits.publishers, { price, timestamp: now });
}

type Offer = Pick<Horizon.ServerApi.OfferRecord, "id" | "amount" | "price_r"> & { selling: { asset_code?: string } };

// Restores the maker's four bootstrap quotes, then buys and sells 1 tUSTRY
// against the best ones. The two trades average to the midpoint of 1.00.
export function tradeOperations(offers: Offer[], maker: string, trader: string, base: Token, counter: Token) {
  const ops = [];
  for (const spread of [1, 2]) {
    const ask = offers.find(o => o.selling.asset_code === base.code && o.price_r.n * 100 === o.price_r.d * (100 + spread));
    if (Number(ask?.amount ?? 0) !== 5) ops.push(Operation.manageSellOffer({
      source: maker, selling: base, buying: counter, amount: "5", price: { n: 100 + spread, d: 100 }, offerId: String(ask?.id ?? 0),
    }));
    // Horizon lists a buy offer as selling the counter asset at the inverse price.
    const bid = offers.find(o => o.selling.asset_code === counter.code && o.price_r.d * 100 === o.price_r.n * (100 - spread));
    if (Number(bid?.amount ?? 0) !== 5 * (100 - spread) / 100) ops.push(Operation.manageBuyOffer({
      source: maker, selling: counter, buying: base, buyAmount: "5", price: { n: 100 - spread, d: 100 }, offerId: String(bid?.id ?? 0),
    }));
  }
  ops.push(Operation.pathPaymentStrictReceive({
    source: trader, destination: trader, sendAsset: counter, sendMax: "1.01", destAsset: base, destAmount: "1",
  }), Operation.pathPaymentStrictReceive({
    source: trader, destination: trader, sendAsset: base, sendMax: "1", destAsset: counter, destAmount: "0.99",
  }));
  return ops;
}

async function renewTrades(client: Client, horizon: Horizon.Server, journal: Journal,
  { marketMaker, trader }: Record<"marketMaker" | "trader", Keypair>, asset: Asset) {
  // An unconfirmed batch may still land, and Horizon can lag behind a confirmed one.
  if (recent(journal, "renew_trades", tradeCooldownSecs, ["ok", "unconfirmed"])) return;
  const { assets } = client.ids;
  const base = new Token("tUSTRY", assets.tUSTRY.issuer);
  const counter = new Token("tUSDC", assets.tUSDC.issuer);
  const { config: { thresholds } } = await client.inputs(asset);
  const horizonTime = async () => Date.parse((await horizon.root()).history_latest_ledger_closed_at) / 1000;
  const { trades } = await readMarket(horizon, base, counter, await horizonTime(), 86_400 - tradeMarginSecs);
  const volume = trades.reduce((sum, t) => sum + t.counterAmount, 0n);
  if (trades.length >= thresholds.min_trades_24h && volume >= thresholds.min_volume_24h_usd) return;

  const offers = await horizon.offers().forAccount(marketMaker.publicKey()).limit(200).call();
  const own = offers.records.filter(o => [o.selling, o.buying].every(a => a.asset_issuer === assets.tUSTRY.issuer));
  const builder = new TransactionBuilder(await client.server.getAccount(trader.publicKey()),
    { fee: "200000", networkPassphrase: Networks.TESTNET });
  for (const op of tradeOperations(own, marketMaker.publicKey(), trader.publicKey(), base, counter)) builder.addOperation(op);
  const tx = builder.setTimeout(180).build();
  tx.sign(trader, marketMaker);
  const hash = Buffer.from(tx.hash()).toString("hex");
  let confirmed = 0;
  await journal.send({ role: "operator", action: "renew_trades", asset }, async () => {
    try {
      confirmed = (await submit(client.server, tx)).createdAt;
    } catch (error) {
      throw error instanceof SubmitError ? error : new SubmitError(hash, "unconfirmed");
    }
    return { hash, value: undefined, ts: confirmed };
  });
  // Let the reporter's snapshot in this pass include the new trades.
  for (let i = 0; i < 20 && await horizonTime() < confirmed; i++) await wait(1500);
}
