import { expect, it } from "vitest";
import { attack, desk, loadDesk, lost } from "../src/data/desk";
import { borrow, borrowed, readPosition, repay, type Visit } from "../src/data/loan";

// Real testnet transactions from throwaway accounts. The other tests need no network.
// DESK_LIVE=1 npm --prefix web test -- desk.live --disable-console-intercept
const live = it.runIf(process.env.DESK_LIVE);

live.each([["high", "10"], ["fall", "0.5"]] as const)("attacks the three pools, story %s at %s", { timeout: 240_000 }, async (story, price) => {
  const { hash, outcome } = await attack(desk!, price);
  console.log(hash, outcome);
  expect(outcome.story).toBe(story);
  expect(lost(outcome, story === "high" ? "market" : "value")).toBeGreaterThan(0n);
  expect(outcome.pools.both.paid).toBe(0n);
});

live("takes a typed price", { timeout: 240_000 }, async () => {
  const { hash, outcome } = await attack(desk!, "2.5");
  console.log(hash, outcome);
  expect(lost(outcome, "market")).toBeGreaterThan(0n);
  expect(outcome.pools.both.paid).toBe(0n);
});

live("answers two visitors at the same moment", { timeout: 300_000 }, async () => {
  const [high, fall] = await Promise.all([attack(desk!, "10"), attack(desk!, "0.5")]);
  console.log(high.hash, fall.hash);
  expect([high.outcome.story, fall.outcome.story]).toEqual(["high", "fall"]);
  expect([high.outcome.pools.both.paid, fall.outcome.pools.both.paid]).toEqual([0n, 0n]);
});

live("borrows and pays back", { timeout: 300_000 }, async () => {
  const visit: Visit = {};
  await borrow(desk!, visit);
  const board = await loadDesk(desk!);
  if (!board.ok) throw new Error(board.reason);
  const position = await readPosition(desk!, visit, board.value);
  console.log(visit.loan, position);
  expect(position.debt).toBeGreaterThanOrEqual(borrowed);
  expect(await repay(desk!, visit)).toBeGreaterThan(0n);
  console.log(visit.repaid);
});
