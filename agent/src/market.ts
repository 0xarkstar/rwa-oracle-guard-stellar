import type { Asset, Horizon } from "@stellar/stellar-sdk";
import type { Snapshot } from "./detect.js";

type Trade = {
  id: string;
  ts: number;
  baseAccount: string | null;
  counterAccount: string | null;
  baseAmount: bigint;
  counterAmount: bigint;
  price: bigint;
};

export type Market = {
  snapshot: Snapshot;
  price: bigint | null;
  previousPrice: bigint | null;
  mid: bigint | null;
  book?: {
    depth: { bid: bigint; ask: bigint };
    quotes: { bid: bigint; ask: bigint };
    bid: Horizon.ServerApi.OrderbookRecord["bids"][number];
    ask: Horizon.ServerApi.OrderbookRecord["asks"][number];
  };
  trades: Trade[];
  windowSecs: number;
};

// Adapted from scripts/src/market.ts. Keep the same seven-decimal rounding
// for book depth and convert to guard units only after summing.
const scale = 10_000_000n;
const priceScale = scale * scale;

function units(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * scale + BigInt(fraction.padEnd(7, "0"));
}

function bookStats({ bids, asks }: Horizon.ServerApi.OrderbookRecord) {
  if (!bids.length || !asks.length) return { mid: null, depth: 0n, book: undefined };
  const bid = bids[0].price_r;
  const ask = asks[0].price_r;
  const midN = BigInt(bid.n) * BigInt(ask.d) + BigInt(ask.n) * BigInt(bid.d);
  const midD = 2n * BigInt(bid.d) * BigInt(ask.d);
  let bidDepth = 0n;
  let askDepth = 0n;
  // Bids sell counter, asks sell base. Include both 2% boundaries.
  for (const side of [bids, asks]) {
    for (const { price_r, amount } of side) {
      const n = BigInt(price_r.n);
      const d = BigInt(price_r.d);
      const price = n * midD * 100n;
      if (price >= 98n * midN * d && price <= 102n * midN * d) {
        if (side === bids) bidDepth += units(amount);
        else askDepth += units(amount) * n / d;
      }
    }
  }
  const depth = { bid: bidDepth * scale, ask: askDepth * scale };
  const quotes = {
    bid: BigInt(bid.n) * priceScale / BigInt(bid.d),
    ask: BigInt(ask.n) * priceScale / BigInt(ask.d),
  };
  return { mid: midN * priceScale / midD, depth: depth.bid + depth.ask,
    book: { bid: bids[0], ask: asks[0], depth, quotes } };
}

export async function readMarket(horizon: Horizon.Server, base: Asset, counter: Asset,
  nowSecs: number, windowSecs: number): Promise<Market> {
  const [orders, first] = await Promise.all([
    horizon.orderbook(base, counter).limit(200).call(),
    horizon.trades().forAssetPair(base, counter).order("desc").limit(200).call(),
  ]);
  const { mid, depth, book } = bookStats(orders);
  const snapshot: Snapshot = {
    volume_24h_usd: 0n, trades_24h: 0, unique_traders_24h: 0,
    depth_usd: depth, ts: BigInt(nowSecs),
  };
  const traders = new Set<string>();
  const trades: Trade[] = [];
  let totalBase = 0n;
  let totalCounter = 0n;
  let previousPrice: bigint | null = null;
  let page = first;
  const oldest = nowSecs - Math.max(86_400, windowSecs);
  pages: while (page.records.length) {
    for (const trade of page.records) {
      const ts = Date.parse(trade.ledger_close_time) / 1000;
      if (ts > nowSecs) continue;
      const counterAmount = units(trade.counter_amount) * scale;
      if (ts < nowSecs - windowSecs && previousPrice === null) {
        previousPrice = counterAmount * priceScale / (units(trade.base_amount) * scale);
      }
      if (ts < oldest) break pages;
      if (ts >= nowSecs - 86_400) {
        snapshot.volume_24h_usd += counterAmount;
        snapshot.trades_24h++;
        if (trade.base_account) traders.add(trade.base_account);
        if (trade.counter_account) traders.add(trade.counter_account);
      }
      if (ts < nowSecs - windowSecs) continue;
      const baseAmount = units(trade.base_amount) * scale;
      totalBase += baseAmount;
      totalCounter += counterAmount;
      trades.push({
        id: trade.id, ts, baseAccount: trade.base_account ?? null, counterAccount: trade.counter_account ?? null,
        baseAmount, counterAmount, price: counterAmount * priceScale / baseAmount,
      });
    }
    page = await page.next();
  }
  snapshot.unique_traders_24h = traders.size;
  const price = totalBase ? totalCounter * priceScale / totalBase : mid;
  return { snapshot, price, previousPrice, mid, trades: trades.reverse(), windowSecs, book };
}
