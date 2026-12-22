import { Asset, Keypair, Operation, type Horizon } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { marketFindings } from "../../agent/src/detect.js";
import { readMarket } from "../../agent/src/market.js";
import { ask, buy, capital, replenish, sweepCost } from "../src/blend/market.js";
import { ownTrade } from "../src/blend/plan.js";
import { scale, token } from "../src/deploy/plan.js";

const issuer = Keypair.random().publicKey();
const [maker, first, second] = [0, 0, 0].map(() => Keypair.random().publicKey());
// Read from testnet on 2026-12-22.
const asks = [{ amount: "4.0000000", price_r: { n: 101, d: 100 } }, { amount: "5.0000000", price_r: { n: 51, d: 50 } }];
const bids = [{ amount: "3.9600000", price: "0.99", price_r: { n: 99, d: 100 } }];

it("buys the resting asks at their posted prices and then trades between attacker accounts", () => {
  expect(sweepCost(asks)).toEqual({ tUSTRY: 9n * token, tUSDC: 91_400_000n });
  expect(() => sweepCost([])).toThrow("no asks");
  const sweep = Operation.fromXdrObject(buy(issuer, first, 9n * token, 91_400_000n));
  expect(sweep).toMatchObject({ type: "pathPaymentStrictReceive", sendMax: "9.1400000", destAmount: "9.0000000", destination: first });
  const offer = Operation.fromXdrObject(ask(issuer, ownTrade.tUSTRY, ownTrade.price));
  expect(offer).toMatchObject({ type: "manageSellOffer", amount: "0.1000000", price: "10", offerId: "0" });
  const own = Operation.fromXdrObject(buy(issuer, second, ownTrade.tUSTRY, ownTrade.tUSDC));
  expect(own).toMatchObject({ sendMax: "1.0000000", destAmount: "0.1000000" });
  // Nobody signs for another account.
  for (const op of [sweep, offer, own]) expect(op.source).toBeUndefined();
});

it("replenishes only the quotes that are gone", () => {
  const all = replenish(issuer, asks, []).map(op => Operation.fromXdrObject(op));
  expect(all).toMatchObject([{ amount: "4.0000000", price: "1.01" }, { amount: "5.0000000", price: "1.02" }]);
  expect(replenish(issuer, asks, [{ amount: "4.0000000", price_r: { n: 202, d: 200 } }])).toHaveLength(1);
  expect(replenish(issuer, asks, asks)).toEqual([]);
});

it("counts the tUSDC of both accounts as capital, although one pays the other", () => {
  const wallets = (a: bigint, b: bigint) => [{ tUSDC: a }, { tUSDC: b }];
  expect(capital({
    start: wallets(190_000_000n, 100_000_000n), swept: wallets(98_600_000n, 100_000_000n), bought: wallets(108_600_000n, 90_000_000n),
  })).toEqual({ asks: "9.1400000", ownTrade: "1.0000000", total: "10.1400000" });
});

// The reporter's own market reader on the trades this attack leaves behind.
async function reporter(secondsAfterSweep: number) {
  const at = 1_797_900_000;
  const trade = (id: string, ago: number, base: string, counter: string, seller: string, buyer: string) => ({
    id, ledger_close_time: new Date((at - ago) * 1000).toISOString(), base_amount: base, counter_amount: counter,
    base_account: seller, counter_account: buyer,
  });
  const records = [
    trade("3", 5, "0.1", "1", first, second),
    trade("2", secondsAfterSweep, "5", "5.1", maker, first), trade("1", secondsAfterSweep, "4", "4.04", maker, first),
  ];
  const none = { records: [], next: async () => none };
  const chain = (value: unknown) => {
    const it: object = new Proxy({}, { get: (_, key) => key === "call" ? async () => value : () => it });
    return it;
  };
  const horizon = { orderbook: () => chain({ bids, asks: [] }), trades: () => chain({ records, next: async () => none }) };
  return readMarket(horizon as unknown as Horizon.Server, new Asset("tUSTRY", issuer), new Asset("tUSDC", issuer), at, 300);
}

it("moves the reporter's price to 10 only once the sweep has left its window", async () => {
  const early = await reporter(60);
  // 10.14 tUSDC for 9.1 tUSTRY.
  expect(early.price).toBe(111_428_571_428_571n);
  const late = await reporter(306);
  expect(late.price).toBe(10n * scale);
  expect(late.snapshot).toMatchObject({ trades_24h: 3, unique_traders_24h: 3, volume_24h_usd: 1_014_000_000_000_000n });
  const findings = marketFindings(late, 250, 1000n * scale, 2, scale);
  expect(findings.map(f => f.kind)).toEqual(["ThinMarket"]);
});
