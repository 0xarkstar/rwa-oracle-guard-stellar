import { Asset, Horizon } from "@stellar/stellar-sdk";

type Trade = Pick<Horizon.ServerApi.TradeRecord,
  "ledger_close_time" | "counter_amount" | "base_account" | "counter_account"> & {
  base_liquidity_pool_id?: string;
  counter_liquidity_pool_id?: string;
};
type Book = Pick<Horizon.ServerApi.OrderbookRecord, "bids" | "asks">;
type Pool = Pick<Horizon.ServerApi.LiquidityPoolRecord, "id" | "reserves" | "fee_bp">;

const scale = 10_000_000n;

function units(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * scale + BigInt(fraction.padEnd(7, "0"));
}

function decimal(value: bigint) {
  return `${value / scale}.${String(value % scale).padStart(7, "0")}`;
}

export function tradeStats(trades: Trade[], windowSecs: number, nowSecs: number) {
  const traders = new Set<string>();
  let volume = 0n;
  let count = 0;
  for (const trade of trades) {
    const time = Date.parse(trade.ledger_close_time) / 1000;
    if (time < nowSecs - windowSecs || time > nowSecs) continue;
    volume += units(trade.counter_amount);
    count++;
    if (trade.base_account) traders.add(trade.base_account);
    if (trade.counter_account) traders.add(trade.counter_account);
  }
  return {
    volume24hUsd: decimal(volume), trades24h: count,
    uniqueTraders24h: traders.size, ts: nowSecs,
  };
}

export function bookStats({ bids, asks }: Book) {
  // Horizon sorts each side best first. Without both sides there is no mid.
  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  let depth = 0n;
  if (bids.length && asks.length) {
    const bid = bids[0].price_r;
    const ask = asks[0].price_r;
    const midN = BigInt(bid.n) * BigInt(ask.d) + BigInt(ask.n) * BigInt(bid.d);
    const midD = 2n * BigInt(bid.d) * BigInt(ask.d);
    const inBand = (n: bigint, d: bigint) => {
      const price = n * midD * 100n;
      return price >= 98n * midN * d && price <= 102n * midN * d;
    };
    // Bids sell counter, asks sell base. Convert only asks to counter.
    for (const { price_r, amount } of bids) {
      if (inBand(BigInt(price_r.n), BigInt(price_r.d))) depth += units(amount);
    }
    for (const { price_r, amount } of asks) {
      const n = BigInt(price_r.n);
      const d = BigInt(price_r.d);
      if (inBand(n, d)) depth += units(amount) * n / d;
    }
  }
  return { bestBid, bestAsk, depthUsd: decimal(depth) };
}

export function poolStats(pool: Pool, base: Asset, counter: Asset) {
  const reserve = (asset: Asset) => {
    const entry = pool.reserves.find(r => r.asset === asset.toString());
    if (!entry) throw new Error("Missing reserve for " + asset.toString());
    return entry.amount;
  };
  const baseReserve = reserve(base);
  const counterReserve = reserve(counter);
  const x = units(baseReserve);
  const y = units(counterReserve);
  return {
    poolId: pool.id, baseReserve, counterReserve, feeBp: pool.fee_bp,
    spotPrice: x && y ? decimal(y * scale / x) : null,
  };
}

async function readTrades(horizon: Horizon.Server, base: Asset, counter: Asset,
  windowSecs: number, nowSecs: number, poolId?: string) {
  let page = await horizon.trades().forAssetPair(base, counter).order("desc").limit(200).call();
  const trades: Trade[] = [];
  while (page.records.length) {
    for (const trade of page.records as Trade[]) {
      if (!poolId || trade.base_liquidity_pool_id === poolId ||
          trade.counter_liquidity_pool_id === poolId) trades.push(trade);
    }
    if (Date.parse(page.records.at(-1)!.ledger_close_time) / 1000 < nowSecs - windowSecs) break;
    page = await page.next();
  }
  return tradeStats(trades, windowSecs, nowSecs);
}

export async function getMarketSnapshot(horizon: Horizon.Server, base: Asset, counter: Asset,
  windowSecs: number, nowSecs: number) {
  const [trades, book] = await Promise.all([
    readTrades(horizon, base, counter, windowSecs, nowSecs),
    horizon.orderbook(base, counter).limit(200).call(),
  ]);
  return { ...trades, ...bookStats(book) };
}

export async function getPoolSnapshot(horizon: Horizon.Server, base: Asset, counter: Asset,
  windowSecs: number, nowSecs: number) {
  const { records } = await horizon.liquidityPools().forAssets(base, counter).call();
  const pool = records[0];
  if (!pool) throw new Error(`No liquidity pool for ${base}/${counter}`);
  const trades = await readTrades(horizon, base, counter, windowSecs, nowSecs, pool.id);
  return { ...trades, ...poolStats(pool, base, counter) };
}
