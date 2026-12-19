import { expect, it } from "vitest";
import { reasons } from "../src/guard.js";
import { dollars, offers } from "../src/payments.js";

const ids = { tUSTRY: "treasury", tUSDC: "dollar", distributor: "recipient", guard: "guard" };
const normal = (price: bigint) => ({ state: ["Normal"] as ["Normal"], price });
const scale = 10n ** 14n;

it("converts USD without floating point loss or sub-atomic truncation", () => {
  expect(dollars("0.01")).toBe(100000n);
  expect(dollars("0.05")).toBe(500000n);
  expect(dollars("1234567890.0000001")).toBe(12345678900000001n);
  for (const invalid of ["0", "-1", "0.00000001", "1e2", "NaN"]) expect(() => dollars(invalid)).toThrow();
});

it("rounds up only the final atomic amount, including sub-unit fractions", () => {
  expect(offers(ids)(100000n, normal(3n * scale))[1].price.amount).toBe("33334");
  expect(offers(ids)(1n, normal(scale + 1n))[1].price.amount).toBe("1");
  expect(offers(ids)(100000n, normal(scale / 2n))[1].price.amount).toBe("200000");
  expect(offers(ids)(100000n, normal(0n))).toHaveLength(1);
});

it("uses the first normal reference across routes for a UTC minute, refreshing at its boundary", () => {
  const quote = offers(ids);
  const first = quote(100000n, normal(scale), 60000);
  expect(quote(100000n, normal(scale * 2n), 119999)).toEqual(first);
  expect(quote(500000n, normal(scale * 2n), 119999)[1].price.amount).toBe("500000");
  expect(quote(100000n, normal(scale * 2n), 120000)[1].price.amount).toBe("50000");
});

it.each(["Caution", "Halt"] as const)("refreshes the price after %s within one minute", state => {
  const quote = offers(ids);
  expect(quote(100000n, normal(scale), 60000)[1].price.amount).toBe("100000");
  expect(quote(100000n, { state: [state], price: scale }, 61000)).toHaveLength(1);
  expect(quote(100000n, normal(scale / 2n), 62000)[1].price.amount).toBe("200000");
});

it("decodes independent guard reason bits in contract order", () => {
  expect(reasons(0)).toEqual([]);
  expect(reasons(1 | 8 | 512 | 1024 | 8192 | 16384)).toEqual([
    "SOURCES_LOW", "NAV_STALE", "THIN_MARKET", "ISSUER_FREEZE", "ADMIN_HALT", "FALLBACK_PRICE",
  ]);
});

it("decodes every guard bit individually and keeps NAV disagreement in mixed masks", () => {
  const flags = [
    "SOURCES_LOW", "NO_SOURCES", "DISPERSION", "NAV_STALE", "FX_STALE", "NAV_DEVIATION",
    "NAV_JUMP", "CLOSED_MARKET_MOVE", "SNAPSHOT_STALE", "THIN_MARKET", "ISSUER_FREEZE",
    "REDEMPTIONS_PAUSED", "CHALLENGED", "ADMIN_HALT", "FALLBACK_PRICE", "SOURCE_CHANGE",
    "REFRESH_REQUIRED", "NAV_DISAGREE",
  ];
  flags.forEach((name, bit) => expect(reasons(1 << bit)).toEqual([name]));
  expect(reasons(0x20000 | 0x40)).toEqual(["NAV_JUMP", "NAV_DISAGREE"]);
});
