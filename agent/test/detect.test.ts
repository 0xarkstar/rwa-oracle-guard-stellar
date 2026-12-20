import { Asset, Horizon } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
  liveFindings, marketFindings, navFindings, snapshotFindings, type Report, type Snapshot,
} from "../src/detect.js";
import { readMarket, type Market } from "../src/market.js";

const usd = 10n ** 14n;
const snapshot: Snapshot = {
  volume_24h_usd: 100n * usd, trades_24h: 100, unique_traders_24h: 100,
  depth_usd: 100n * usd, ts: 90_000n,
};

function report(state: Report["state"][0]): Report {
  return {
    state: [state], reasons: 0, price: usd, nav_usd: usd, median: usd,
    sources_fresh: 2, sources_total: 2, timestamp: snapshot.ts,
  };
}

it("only challenges a stricter live state", () => {
  for (const stored of ["Normal", "Caution", "Halt"] as const) {
    for (const live of ["Normal", "Caution", "Halt"] as const) {
      const stricter = (stored === "Normal" && live !== stored) || (stored === "Caution" && live === "Halt");
      expect(liveFindings(report(stored), report(live)).map(f => f.kind))
        .toEqual(stricter ? ["LiveStateMismatch"] : []);
    }
  }
});

function market(...prices: bigint[]): Market {
  const trades = prices.map((price, i) => ({
    id: String(i), ts: 89_900 + i, baseAccount: "a", counterAccount: "b",
    baseAmount: usd, counterAmount: price, price,
  }));
  const price = prices.reduce((total, p) => total + p, 0n) / BigInt(prices.length);
  return { snapshot, price, trades, windowSecs: 300, previousPrice: usd, mid: null };
}

it("requires a strict move and strictly low volume for ThinMarket", () => {
  const boundary = 101n * usd / 100n;
  expect(marketFindings(market(boundary), 100, 3n * usd, 2)).toEqual([]);
  const moved = market(boundary + 1n);
  const total = boundary + 1n;
  expect(marketFindings(moved, 100, total, 1)).toEqual([]);
  expect(marketFindings(moved, 100, total + 1n, 1)).toMatchObject([
    { kind: "ThinMarket", evidence: { trades: moved.trades, volumeUsd: total } },
  ]);
});

it("counts distinct accounts inclusively and requires a cycle for wash trading", () => {
  const moved = market(usd, 2n * usd, usd);
  moved.trades[1].baseAccount = "b";
  moved.trades[1].counterAccount = "c";
  moved.trades[2].baseAccount = "c";
  moved.trades[2].counterAccount = "a";
  expect(marketFindings(moved, 100, 0n, 2)).toEqual([]);
  expect(marketFindings(moved, 100, 0n, 3).map(f => f.kind)).toEqual(["ThinMarket", "WashTrading"]);
  moved.trades[2].counterAccount = "d";
  expect(marketFindings(moved, 100, 5n * usd, 3).map(f => f.kind)).toEqual(["ThinMarket"]);
});

it("only counts price-moving round trips as wash trading", () => {
  const roundTrip = (price: bigint) => {
    const m = market(price + usd / 20n, price - usd / 20n);
    m.trades[1].baseAccount = "b";
    m.trades[1].counterAccount = "a";
    return marketFindings(m, 100, 0n, 2).map(f => f.kind);
  };
  const boundary = usd * 99n / 100n;
  expect(roundTrip(boundary)).toEqual([]);
  expect(roundTrip(boundary - 1n)).toEqual(["ThinMarket", "WashTrading"]);
});

it("does not infer a wash from repeated sales in one direction", () => {
  expect(marketFindings(market(usd, 2n * usd), 100, 0n, 2).map(f => f.kind)).toEqual(["ThinMarket"]);
});

it("flags a self-cross by itself, never two missing accounts", () => {
  const crossing = market(usd);
  crossing.trades[0].counterAccount = "a";
  expect(marketFindings(crossing, 100, 0n, 0)).toMatchObject([{ kind: "WashTrading" }]);
  crossing.trades[0].baseAccount = crossing.trades[0].counterAccount = null;
  expect(marketFindings(crossing, 100, 0n, 0)).toEqual([]);
});

it.each(["volume_24h_usd", "trades_24h", "unique_traders_24h", "depth_usd"] as const)(
  "checks %s against the independently observed value", field => {
    const amount = (n: number) => typeof snapshot[field] === "bigint" ? BigInt(n) * usd : n;
    const posted = (n: number) => ({ ...snapshot, [field]: amount(n) });
    expect(snapshotFindings(posted(101), snapshot, 100)).toEqual([]);
    expect(snapshotFindings(posted(98), snapshot, 100)).toMatchObject([{ kind: "FalseSnapshot" }]);
  });

it("only compares matched timestamps and can omit historical depth", () => {
  const posted = { ...snapshot, depth_usd: 0n };
  expect(snapshotFindings(posted, { ...snapshot, ts: 90_001n }, 0)).toEqual([]);
  expect(snapshotFindings(posted, snapshot, 0, false)).toEqual([]);
  expect(snapshotFindings(snapshot, posted, 0)).toMatchObject([{ kind: "FalseSnapshot" }]);
});

it("prorates NAV accrual and allows exact tolerance in either direction", () => {
  const previous = { price: usd, timestamp: 10n };
  const detect = (price: bigint, timestamp = 43_210n) =>
    navFindings(previous, { price, timestamp }, 10, 15);
  for (const sign of [-1n, 1n]) {
    const limit = usd + sign * usd * 20n / 10_000n;
    expect(detect(limit)).toEqual([]);
    expect(detect(limit + sign)).toMatchObject([{ kind: "NavMisreport" }]);
  }
  expect(detect(2n * usd, previous.timestamp - 1n)).toEqual([]);
  expect(detect(2n * usd, previous.timestamp)).toMatchObject([{ kind: "NavMisreport" }]);
});

afterEach(() => vi.unstubAllGlobals());

function mockMarket(withAsks = true, withTrades = true) {
  const trade = (time: number, base: string, counter: string) => ({
    id: String(time), ledger_close_time: new Date(time * 1000).toISOString(),
    base_amount: base, counter_amount: counter, base_account: "a", counter_account: "b",
  });
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    if (url.pathname === "/order_book") return Response.json({
      bids: [{ price_r: { n: 198, d: 100 }, amount: "5" }],
      asks: withAsks ? [{ price_r: { n: 202, d: 100 }, amount: "3" }] : [],
    });
    if (url.pathname !== "/trades") throw new Error("Unexpected endpoint");
    const records = !withTrades ? [] : url.searchParams.has("cursor")
      ? [trade(3_600, "1", "0.0000001"), trade(3_599, "1", "1")]
      : [trade(90_001, "1", "1"), trade(90_000, "2", "5"), trade(89_700, "1", "4")];
    return Response.json({ _embedded: { records }, _links: { next: { href: "/trades?cursor=next" } } });
  });
  return readMarket(new Horizon.Server("https://example.invalid"), Asset.native(), Asset.native(), 90_000, 300);
}

it("pages through inclusive 24h boundaries and computes the last window's VWAP", async () => {
  const result = await mockMarket();
  expect(result.snapshot).toEqual({
    volume_24h_usd: 9n * usd + 10_000_000n, trades_24h: 3, unique_traders_24h: 2,
    depth_usd: 1106n * usd / 100n, ts: 90_000n,
  });
  expect(result.price).toBe(3n * usd);
  expect(result.trades.map(t => t.id)).toEqual(["89700", "90000"]);
});

it("falls back to a two-sided mid only", async () => {
  expect((await mockMarket(true, false)).price).toBe(2n * usd);
  expect((await mockMarket(false, false)).price).toBeNull();
});

it("checks quote-only moves against the trade or earlier mid with the same strict threshold", async () => {
  const book = await mockMarket(true, false);
  const minimum = book.snapshot.depth_usd + 1n;
  const detect = (previousPrice: bigint | null, previousMid?: bigint) =>
    marketFindings({ ...book, previousPrice }, 250, minimum, 0, undefined, previousMid);
  expect(detect(null)).toEqual([]);
  expect(detect(2n * usd, usd)).toEqual([]);
  expect(detect(usd, 2n * usd)).toMatchObject([{ kind: "ThinMarket", evidence: { referenceSource: "trade" } }]);
  expect(detect(null, usd)).toMatchObject([{ kind: "ThinMarket", evidence: { referenceSource: "book" } }]);
  for (const sign of [-1n, 1n]) {
    const mid = usd + sign * usd / 40n;
    const check = (price: bigint) => marketFindings({ ...book, price, mid: price }, 250, minimum, 0, usd);
    expect(check(mid)).toEqual([]);
    expect(check(mid + sign).map(f => f.kind)).toEqual(["ThinMarket"]);
  }
  expect(marketFindings(await mockMarket(false, false), 250, usd, 2, usd)).toEqual([]);
});

it.each([
  { side: "ask", reference: usd, depth: 606n * usd / 100n },
  { side: "bid", reference: 3n * usd, depth: 5n * usd },
])("requires strictly low $side depth even when the opposite side covers the shortfall",
  async ({ side, reference, depth }) => {
    const book = await mockMarket(true, false);
    expect(book.snapshot.depth_usd).toBe(1106n * usd / 100n);
    const detect = (minimum: bigint) => marketFindings(book, 250, minimum, 2, reference);
    expect(detect(depth + 1n)).toMatchObject([{ kind: "ThinMarket", evidence: { side, depthUsd: depth } }]);
    expect(detect(depth)).toEqual([]);
    expect(detect(depth - 1n)).toEqual([]);
  });
