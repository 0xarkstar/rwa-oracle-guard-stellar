import { expect, it } from "vitest";
import { assertGuardedExerciseRefused, reaction } from "../src/attack/plan.js";
import fixture from "./fixtures/attack.json" with { type: "json" };

it("decodes guard prediction deferrals with reason bits", () => {
  expect(reaction(fixture.reactions.predictionDeferredGuard)).toEqual({
    status: "Deferred", reason: "Guard", reasons: ["THIN_MARKET", "CHALLENGED"],
  });
  expect(reaction(fixture.reactions.predictionDeferredMissing)).toEqual({
    status: "Deferred", reason: "MissingPrice",
  });
});

it("decodes option deferrals and settlement prices", () => {
  expect(reaction(fixture.reactions.optionDeferred)).toEqual({ status: "Deferred" });
  expect(reaction(["Settled", BigInt(fixture.reactions.optionSettled)])).toEqual({
    status: "Settled", price: 120000000000000n,
  });
});

it("decodes prediction settlement sides", () => {
  const value = fixture.reactions.predictionSettledYes;
  expect(reaction(["Settled", value.side, BigInt(value.price)])).toEqual({
    status: "Settled", side: "Yes", price: 120000000000000n,
  });
  expect(reaction(["Settled", ["No"], 100000000000000n])).toEqual({
    status: "Settled", side: "No", price: 100000000000000n,
  });
});

it("decodes void and perp liquidation outcomes", () => {
  expect(reaction(fixture.reactions.void)).toEqual({ status: "Void" });
  expect(reaction(fixture.reactions.perpPaused)).toEqual({ status: "OraclePaused" });
  expect(reaction(["Paid", BigInt(fixture.reactions.perpPaid)])).toEqual({
    status: "Liquidated", fee: 5000000n,
  });
});

it("accepts only a deferred guarded call exercise", () => {
  expect(() => assertGuardedExerciseRefused({ status: "NotFinal" }, false)).not.toThrow();
  expect(() => assertGuardedExerciseRefused({ status: "Exercised", amount: 10n }, true))
    .toThrow("Guarded call exercise did not defer: Exercised");
  expect(() => assertGuardedExerciseRefused({ status: "Finalized" }, false))
    .toThrow('Guarded call exercise did not defer: {"status":"Finalized"}');
  expect(() => assertGuardedExerciseRefused({ status: "NotFinal" }, true))
    .toThrow("Guarded call exercise did not defer: Exercised");
});

it("rejects malformed or unexpected consumer results", () => {
  expect(() => reaction(null)).toThrow("Missing consumer result");
  expect(() => reaction(fixture.reactions.invalid)).toThrow("Unexpected consumer result");
  expect(() => reaction(["Settled", ["Maybe"], 1n])).toThrow("Unexpected consumer result");
  expect(() => reaction(["Deferred", ["Guard", "bad"]])).toThrow("Unexpected consumer result");
});
