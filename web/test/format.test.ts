import { expect, it } from "vitest";
import { reasons } from "../../shared/guard";
import { decimal, isOld, span, usd } from "../src/data/format";
import { say } from "../src/ui/reasons";

it("formats fixed-point numbers without losing digits", () => {
  expect(usd("120000000000000")).toBe("1.20");
  expect(usd(5952899999999n)).toBe("0.05952899999999");
  expect(decimal(9007199254740993123456789n, 7)).toBe("900719925474099312.3456789");
  expect(decimal(-5n, 7)).toBe("-0.0000005");
  expect(decimal(0n, 7)).toBe("0");
});

it("writes ages the short way", () => {
  expect([-5, 0, 59, 240, 7200, 129_600, 165_600, 259_200].map(span)).toEqual([
    "0 s", "0 s", "59 s", "4 min", "2 h", "1 d 12 h", "1 d 22 h", "3 d",
  ]);
});

it("calls a round old after two buckets", () => {
  expect([1600, 1601].map(now => isOld(1000, now))).toEqual([false, true]);
});

it("has its own plain words for every reason flag", () => {
  const flags = reasons(-1);
  expect(flags).toHaveLength(18);
  const words = say(flags);
  expect(new Set(words).size).toBe(flags.length);
  expect(words.filter(w => flags.includes(w))).toEqual([]);
  expect(say(["NAV_STALE"], { navTs: 1000, navMaxAgeSecs: 120 }, 1240)).toEqual(["The issuer's NAV is 4 min old. The limit is 2 min."]);
  expect(say(["NAV_STALE"], { navTs: 1000, navMaxAgeSecs: 345_600 }, 1240)).toEqual(["The issuer's NAV is older than its age limit."]);
  expect(words.at(-1)).toMatch(/last good one/);
});
