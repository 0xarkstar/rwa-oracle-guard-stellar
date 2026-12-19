import { Asset, Horizon } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { bookStats, getMarketSnapshot, getPoolSnapshot, poolStats, tradeStats } from "../src/market.js";
import book from "./fixtures/book.json" with { type: "json" };
import trades from "./fixtures/trades.json" with { type: "json" };
import pool from "./fixtures/pool.json" with { type: "json" };

const now = Date.parse("2026-12-19T00:00:00Z") / 1000;
const base = new Asset("CETES", pool.reserves[1].asset.split(":")[1]);
const counter = Asset.native();
const horizon = new Horizon.Server("https://example.invalid");

afterEach(() => vi.unstubAllGlobals());

function mockHorizon() {
  const requests: URL[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    requests.push(url);
    if (url.pathname === "/order_book") return Response.json(book);
    if (url.pathname === "/liquidity_pools") return Response.json({ _embedded: { records: [pool] } });
    if (url.pathname !== "/trades") throw new Error("Unexpected endpoint");
    const second = url.searchParams.get("cursor") === "next";
    return Response.json({
      _embedded: { records: trades[second ? 1 : 0] },
      _links: { next: { href: second ? "/unexpected" : "/trades?cursor=next" } },
    });
  });
  return requests;
}

it("pages descending trades through both inclusive edges and counts each account once", async () => {
  const requests = mockHorizon();
  expect(await getMarketSnapshot(horizon, base, counter, 86400, now)).toEqual({
    volume24hUsd: "2.0000001", trades24h: 3, uniqueTraders24h: 3, ts: now,
    bestBid: "1.9800000", bestAsk: "2.0200000", depthUsd: "15.1000000",
  });
  const pages = requests.filter(r => r.pathname === "/trades");
  expect(pages).toHaveLength(2);
  expect(pages[0].searchParams.get("order")).toBe("desc");
  expect(pages[0].searchParams.get("base_asset_code")).toBe("CETES");
  expect(pages[1].searchParams.get("cursor")).toBe("next");
});

it("keeps the seventh decimal past Number.MAX_SAFE_INTEGER in stroops", () => {
  const trade = { ...trades[0][1], counter_amount: "1000000000.0000001" };
  expect(tradeStats([trade, trade], 10, now).volume24hUsd).toBe("2000000000.0000002");
  expect(tradeStats([], 10, now)).toMatchObject({ volume24hUsd: "0.0000000", trades24h: 0, uniqueTraders24h: 0 });
});

it("includes both 2% boundaries and converts only ask amounts to counter", () => {
  expect(bookStats(book).depthUsd).toBe("15.1000000");
});

it("does not invent a mid for empty or one-sided books", () => {
  expect(bookStats({ bids: [], asks: [] })).toEqual({ bestBid: null, bestAsk: null, depthUsd: "0.0000000" });
  expect(bookStats({ bids: book.bids, asks: [] })).toEqual({ bestBid: "1.9800000", bestAsk: null, depthUsd: "0.0000000" });
  expect(bookStats({ bids: [], asks: book.asks })).toEqual({ bestBid: null, bestAsk: "2.0200000", depthUsd: "0.0000000" });
});

it("matches reserves by asset, includes only pool trades and excludes the pool from traders", async () => {
  const requests = mockHorizon();
  expect(await getPoolSnapshot(horizon, base, counter, 86400, now)).toEqual({
    poolId: pool.id, baseReserve: "490.0870835", counterReserve: "241.3996057",
    spotPrice: "0.4925647", feeBp: 30, volume24hUsd: "0.0000001", trades24h: 1,
    uniqueTraders24h: 1, ts: now,
  });
  expect(requests[0].searchParams.get("reserves")).toBe(base.toString() + ",native");
  expect(() => poolStats({ ...pool, reserves: [] }, base, counter)).toThrow("Missing reserve");
});
