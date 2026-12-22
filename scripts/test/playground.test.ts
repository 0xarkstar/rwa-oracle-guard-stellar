import { Address, Keypair } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { lines, parsePrice, type Outcome } from "../src/playground/attack.js";
import { guardConfigs } from "../src/playground/config.js";
import { deployment, keyRoles, type KeyRole } from "../src/testnet.js";

const keys = Object.fromEntries(keyRoles.map(role => [role, Keypair.random()])) as Record<KeyRole, Keypair>;
const id = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
const ids = { playground: id(1), feedA: id(2), feedB: id(3) };
const scale = 10n ** 14n;

it("gives both guards the same config except for the NAV, open at any hour", () => {
  const { withoutNav, withNav } = guardConfigs(deployment(keys, "deployed"), ids);
  expect({ ...withNav, nav: undefined }).toEqual(withoutNav);
  // contracts/playground/src/test.rs uses the same values.
  expect(withNav).toEqual({
    sources: [ids.feedA, ids.feedB].map(contract => ({
      source: { tag: "Sep40", values: [{ contract, asset: { tag: "Other", values: ["tUSTRY"] } }] }, max_age_secs: 900n,
    })),
    fx: [], token: undefined, watch_holders: [], attesters: [], min_attesters: 0,
    issuer: ids.feedA, challenge_contract: undefined,
    nav: {
      publishers: [ids.playground], nav_quorum: 1, max_age_secs: 345_600n, quote: { tag: "Usd", values: [] },
      expected_daily_accrual_bps: 1, jump_tolerance_bps: 20, nav_agree_bps: 10,
    },
    thresholds: {
      max_fallback_age_secs: 3600n, min_sources: 2, max_dispersion_bps: 50, nav_dev_caution_bps: 50,
      nav_dev_halt_bps: 300, snapshot_max_age_secs: 3600n, min_volume_24h_usd: 0n, min_trades_24h: 0, closed_move_bps: 50,
    },
    schedule: { always_open: true, weekday_mask: 127, open_minute: 0, close_minute: 1440 },
  });
});

it("reads the price exactly and keeps it in bounds", () => {
  expect(parsePrice("10")).toBe(10n * scale);
  expect(parsePrice("0.00000000000001")).toBe(1n);
  expect(parsePrice("1000")).toBe(1000n * scale);
  for (const text of [undefined, "", "0", "-1", "1000.1", "1e3", "1,5", "0.000000000000001"]) {
    expect(() => parsePrice(text)).toThrow("Give a price");
  }
});

it("prints what each oracle served and that no pool is involved", () => {
  const false10 = { price: 10n * scale, would_lend: 9n * scale };
  const outcome: Outcome = {
    attack_price: 10n * scale, nav: scale, collateral_factor_bps: 9000, timestamp: 1n, single_feed: false10,
    guard_without_nav: { ...false10, state: ["Normal"], reasons: 0 },
    guard_with_nav: { price: null, would_lend: 0n, state: ["Halt"], reasons: 0x4020 },
  };
  const text = lines(outcome);
  expect(text[1]).toBe("One feed: USD 10.00000000000000. A pool would lend USD 8.10000000000000 against 1 tUSTRY.");
  expect(text[2]).toContain("USD 10.00000000000000, Normal. A pool");
  expect(text[3]).toBe("Two feeds, guard with the NAV: no price, Halt NAV_DEVIATION FALLBACK_PRICE. " +
    "A pool would lend USD 0.00000000000000 against 1 tUSTRY.");
  expect(text[4]).toBe("These amounts use the collateral factor 0.9 times 0.9 for the loan, like our recorded pools. " +
    "The amounts in the transaction use only the first. No lending pool is involved.");
});
