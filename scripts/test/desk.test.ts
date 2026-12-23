import { Address, Keypair, SorobanDataBuilder, xdr } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { allowNextCheckpoints } from "../../shared/checkpoints.js";
import { reserveSettings } from "../src/blend/plan.js";
import { amounts, guardConfigs, plan } from "../src/desk/config.js";
import { lines, type Outcome } from "../src/desk/run.js";
import { deployment, keyRoles, type KeyRole } from "../src/testnet.js";

const keys = Object.fromEntries(keyRoles.map(role => [role, Keypair.random()])) as Record<KeyRole, Keypair>;
const id = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
const ids = { desk: id(1), feedA: id(2), feedB: id(3), collateral: id(4), loan: id(5) };
const usd = 10n ** 14n, token = 10n ** 7n;

it("gives both guards the same config except for the value", () => {
  const { marketOnly, withValue, loan } = guardConfigs(deployment(keys, "deployed"), ids);
  expect({ ...withValue, nav: undefined }).toEqual(marketOnly);
  // contracts/desk/src/test.rs uses the same values.
  const sources = (asset: string, max_age_secs: bigint) => [ids.feedA, ids.feedB].map(contract => ({
    source: { tag: "Sep40", values: [{ contract, asset: { tag: "Stellar", values: [asset] } }] }, max_age_secs }));
  expect(withValue).toEqual({
    sources: sources(ids.collateral, 1800n), fx: [], token: undefined, watch_holders: [], attesters: [], min_attesters: 0,
    issuer: ids.feedA, challenge_contract: undefined,
    nav: {
      publishers: [ids.desk], nav_quorum: 1, max_age_secs: 345_600n, quote: { tag: "Usd", values: [] },
      expected_daily_accrual_bps: 1, jump_tolerance_bps: 20, nav_agree_bps: 10,
    },
    thresholds: {
      max_fallback_age_secs: 3600n, min_sources: 2, max_dispersion_bps: 50, nav_dev_caution_bps: 50,
      nav_dev_halt_bps: 300, snapshot_max_age_secs: 3600n, min_volume_24h_usd: 0n, min_trades_24h: 0, closed_move_bps: 50,
    },
    schedule: { always_open: true, weekday_mask: 127, open_minute: 0, close_minute: 1440 },
  });
  expect(loan).toEqual({ ...marketOnly, sources: sources(ids.loan, 86_400n) });
});

it("has room for every visitor that the stock serves", () => {
  const { collateral, borrowable } = plan.reserves;
  const factor = 10n ** 7n;
  expect(collateral.supply_cap).toBeGreaterThan(amounts.collateral + amounts.stock);
  const loan = (dustry: bigint, usd: bigint) =>
    dustry * usd / 100n * BigInt(collateral.c_factor) / factor * BigInt(borrowable.l_factor) / factor;
  const left = amounts.liquidity * BigInt(borrowable.max_util) / factor - loan(amounts.stock, 110n);
  // An attack at USD 10 on top of all visitors' loans.
  expect(left).toBeGreaterThan(loan(amounts.collateral, 1000n));
  expect(amounts.reserve).toBeGreaterThan(amounts.stock / 100n);
  expect(plan.reserves).toEqual({ collateral: { ...reserveSettings.collateral, l_factor: 0, supply_cap: 1_200_000n * token },
    borrowable: { ...reserveSettings.borrowable, c_factor: 0 } });
});

it("prints what each pool read and did", () => {
  const price = { price: usd, timestamp: 1n };
  const outcome: Outcome = {
    target: ["Market"], attack_price: 10n * usd, market: price, value: price, collateral: 120n * token,
    honest_limit: 97n * token, market_worth: 120n * token, market_age_secs: 60n, asked: 950n * token, timestamp: 2n,
    market_pool: { price: 10n * usd, paid: 950n * token, refusal: null },
    value_pool: { price: usd, paid: 0n, refusal: 1205 }, both_pool: { price: null, paid: 0n, refusal: 0 },
    market_guard: { state: ["Normal"], reasons: 0 }, both_guard: { state: ["Halt"], reasons: 0x4020 },
    honest_loan: { asked: 97n * token, paid: 0n, refusal: 0 },
  };
  expect(lines(outcome).slice(2)).toEqual([
    "market pool: USD 10.00000000000000, paid 950.0000000 dUSD",
    "value pool: USD 1.00000000000000, refused, Blend error 1205",
    "both pool: no price, refused, no error number",
    "Guard of the market pool: Normal", "Guard of the both pool: Halt NAV_DEVIATION FALLBACK_PRICE",
    "An honest loan of 97.0000000 dUSD from the both pool: refused, no error number",
  ]);
});

const key = (name: string, n: bigint) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(ids.desk).toScAddress(), durability: xdr.ContractDataDurability.persistent,
  key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar")]), xdr.ScVal.scvU64(n)]),
}));

it("declares the checkpoints that other attacks can make necessary, once and around the end of the ring", () => {
  const written = [key("Checkpoint", 86_399n), key("Checkpoint", 86_400n)];
  const data = new SorobanDataBuilder().setFootprint([key("Config", 1n), key("Count", 1n), key("Checkpoint", 0n), key("Checkpoint", 50n)], written);
  allowNextCheckpoints(data, xdr);
  const text = (keys: xdr.LedgerKey[]) => keys.map(k => k.toXdr("base64")).sort();
  expect(text(data.getReadWrite())).toEqual(text([key("Count", 1n), ...written, ...[86_401n, 0n, 1n, 2n].map(n => key("Checkpoint", n))]));
  expect(text(data.getReadOnly())).toEqual(text([key("Config", 1n),
    ...[3n, 4n, 50n, 51n, 52n, 53n, 54n].map(n => key("Checkpoint", n))]));
});

it("keeps the marks of archived entries on the same entries, so that the first attack after a pause is restored", () => {
  const written = [key("Checkpoint", 7n), key("Held", 1n), key("Checkpoint", 9n), key("Latest", 1n)];
  const archivedSorobanEntries = [1, 3];
  const { resources, resourceFee } = new SorobanDataBuilder().setFootprint([key("Count", 1n)], written).build();
  const data = new SorobanDataBuilder(new xdr.SorobanTransactionData({
    ext: xdr.SorobanTransactionDataExt.resourceExt(new xdr.SorobanResourcesExtV0({ archivedSorobanEntries })), resources, resourceFee,
  }));
  allowNextCheckpoints(data, xdr);
  const { ext } = data.build(), sent = data.getReadWrite(), text = (k: xdr.LedgerKey) => k.toXdr("base64");
  if (ext.type !== "resourceExt") throw new Error("The marks are gone");
  expect(ext.resourceExt.archivedSorobanEntries.map(i => text(sent[i]))).toEqual(archivedSorobanEntries.map(i => text(written[i])));
  expect(sent.length).toBeGreaterThan(written.length);
});
