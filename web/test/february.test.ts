import { expect, it } from "vitest";
import { replayFebruary } from "../src/pooltest/february";
import { offline } from "./fixtures/offline";

it("repeats February's two loans to the unit, and refuses both when the false price was stored once", async () => {
  const night = await replayFebruary(offline());
  // The debt is what the ledger held before the second loan.
  expect(night.false).toEqual([
    { lent: 1_000_196.7040837, symbol: "USDC", debt: "8622715615541" },
    { lent: 61_249_278.3064502, symbol: "XLM", debt: "610846237149994" },
  ]);
  expect(night.once).toEqual([{ refused: "the pool stops" }, { refused: "the pool stops" }]);
  expect(night.honest).toEqual([1, 2].map(() => ({ refused: "the loan is larger than the collateral allows" })));
});
