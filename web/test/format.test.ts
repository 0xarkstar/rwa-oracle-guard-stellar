import { expect, it } from "vitest";
import { reasons } from "../../shared/guard";
import { age, decimal, explain, usd } from "../src/data/format";

it("formats fixed-point numbers without losing digits", () => {
  expect(usd("120000000000000")).toBe("1.20");
  expect(usd(5952899999999n)).toBe("0.05952899999999");
  expect(decimal(9007199254740993123456789n, 7)).toBe("900719925474099312.3456789");
  expect(decimal(-5n, 7)).toBe("-0.0000005");
  expect(decimal(0n, 7)).toBe("0");
});

it("writes ages in at most two units", () => {
  expect([0, 59, 60, 3725, 86_400, 183_600].map(age)).toEqual([
    "0 seconds", "59 seconds", "1 minute", "1 hour 2 minutes", "1 day", "2 days 3 hours",
  ]);
});

it("has its own sentence for every reason flag", () => {
  const flags = reasons(-1);
  expect(flags).toHaveLength(18);
  expect(new Set(flags.map(explain)).size).toBe(flags.length);
  expect(() => explain("NEW_FLAG")).toThrow("NEW_FLAG");
});
