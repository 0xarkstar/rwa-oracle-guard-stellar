import { xdr } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { decodeOutcome, type Attack } from "../src/data/playground";
import { answerCards, distance, lesson, progressList, spoken } from "../src/ui/answers";
import fixture from "./fixtures/attacks.json";

// Four calls sent from the page on 2026-12-22.
const { attacks } = fixture;
const attack = (price: keyof typeof attacks): Attack => {
  const { hash, ledger, returnValue } = attacks[price];
  return { hash, ledger, account: "", explorerUrl: "", ...decodeOutcome(xdr.ScVal.fromXdr(returnValue, "base64")) };
};
const told = (a: Attack) => answerCards(a).split("</article>").slice(0, 3).map(html => ({
  tone: /class="oracle (\w*)"/.exec(html)![1], text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
}));

it("shows that two feeds agree on 10 and the issuer's value stops it", () => {
  const [one, several, guard] = told(attack("10.00"));
  expect(one).toEqual({ tone: "bad", text: "One feed Reads the first feed. 10.00 No state. It always answers. It repeats your price. 8.10 USD a pool would lend for 1 tUSTRY" });
  expect(several).toEqual({ tone: "bad", text: expect.stringMatching(/10\.00 Normal Both feeds say 10\.00, so nothing looks wrong\. 8\.10 USD/) });
  expect(guard).toEqual({ tone: "good", text: expect.stringMatching(/none Halt The feeds are 900% above the issuer's value\. 0\.00 USD/) });
  expect(lesson(attack("10.00"))).toBe("Two feeds agreed and were both wrong.");
});

it("serves a price close to the issuer's value everywhere", () => {
  expect(told(attack("1.004")).map(c => c.tone)).toEqual(["", "", "good"]);
  expect(told(attack("1.004"))[2].text).toMatch(/1\.004 Normal The feeds are 0\.4% above the issuer's value\. 0\.81324 USD/);
});

it("shows CAUTION with the price the guard held", () => {
  const [one, , guard] = told(attack("1.01"));
  expect(one).toMatchObject({ tone: "", text: expect.stringContaining(" 1.01 ") });
  expect(guard).toEqual({ tone: "careful", text: expect.stringMatching(/1\.005 Caution The feeds are 1% above the issuer's value\. The guard holds its price near that value\. 0\.81405 USD/) });
  expect(spoken(attack("1.01"))).toMatch(/Caution, price 1\.005, would lend 0\.81405 USD\.$/);
});

it("says whom a low price hurts", () => {
  expect(told(attack("0.5"))[2].text).toMatch(/none Halt The feeds are 50% below/);
  expect(lesson(attack("0.5"))).toMatch(/honest borrowers liquidated/);
});

it("takes state and reasons from the answer, not from the price", () => {
  const real = attack("1.004");
  const stale = { ...real, guardWithNav: { ...real.guardWithNav, state: "Halt" as const, price: null, reasons: ["NAV_STALE", "FALLBACK_PRICE"], wouldLend: "0.00" } };
  const [one, , guard] = told(stale);
  expect(one.tone).toBe("");
  expect(guard.text).toMatch(/none Halt .*older than its age limit\. 0\.00 USD/);
  expect(guard.text).not.toMatch(/last good one/);
  expect(lesson(stale)).toBe("Three oracles, one transaction.");
});

it("never rounds a distance to the wrong side", () => {
  expect(["0.00000000000001", "0.9999", "1.00", "1000"].map(p => distance(p, "1.00"))).toEqual([
    "The feeds are more than 99% below the issuer's value.", "The feeds are less than 0.1% below the issuer's value.",
    "The feeds match the issuer's value.", "The feeds are 99,900% above the issuer's value."]);
});

it("shows the step under way and where it failed", () => {
  const rows = (html: string) => [...html.matchAll(/<li class="(\w+)"/g)].map(m => m[1]);
  const base = { funding: 4.4, sending: 0 };
  expect(rows(progressList({ ...base, step: "funding", end: "running" }))).toEqual(["done", "now", "todo"]);
  expect(rows(progressList({ ...base, step: "funding", end: "failed" }))).toEqual(["done", "fail", "todo"]);
  expect(rows(progressList({ ...base, step: "simulating", end: "running" }))).toEqual(["done", "done", "now"]);
  expect(progressList({ ...base, step: "simulating", end: "failed" })).toMatch(/4 s.*Not sent/);
  expect(rows(progressList({ ...base, step: "confirming", hash: "ab", end: "done" }))).toEqual(["done", "done", "done"]);
});
