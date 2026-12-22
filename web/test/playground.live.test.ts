import { expect, it } from "vitest";
import { attackPrice } from "../src/data/playground";

// Sends one real testnet transaction. The unit tests in playground.test.ts need no network.
// PLAYGROUND_LIVE=1 npm --prefix web test -- playground.live --disable-console-intercept
it.runIf(process.env.PLAYGROUND_LIVE)("attacks the price on testnet", { timeout: 180_000 }, async () => {
  const steps: string[] = [];
  const result = await attackPrice("10", step => steps.push(step));
  console.log(steps, result);
  expect(result).toMatchObject({
    attackPrice: "10.00", nav: "1.00", collateralFactor: 0.9,
    singleFeed: { price: "10.00", wouldLend: "8.10" },
    guardWithoutNav: { price: "10.00", state: "Normal", reasons: [], wouldLend: "8.10" },
    guardWithNav: { price: null, state: "Halt", reasons: ["NAV_DEVIATION", "FALLBACK_PRICE"], wouldLend: "0.00" },
  });
});
