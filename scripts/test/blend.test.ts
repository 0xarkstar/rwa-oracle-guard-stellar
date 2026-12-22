import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { recordPath } from "../src/attack/record.js";
import { customContractId, sha256, submitArgs } from "../src/blend/chain.js";
import {
  backstopThreshold, badDebt, borrowable, breakEven, healthFactor, healthy, positionData, type Positions, type Reserve,
} from "../src/blend/math.js";
import { attackCollateral, ownTrade } from "../src/blend/plan.js";
import { refusal, trace } from "../src/blend/refusal.js";
import { outcome } from "../src/blend/result.js";
import { scale, token } from "../src/deploy/plan.js";
import deployment from "../../deployments/testnet.json" with { type: "json" };
import run from "../../runs/blend-pool-1797904887227.json" with { type: "json" };
import earlier from "../../runs/blend-pool-1797901026603.json" with { type: "json" };
import fixture from "./fixtures/blend.json" with { type: "json" };

// Records store every i128 as a decimal string.
function revive<T>(value: unknown): T {
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value) as T;
  if (Array.isArray(value)) return value.map(revive) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revive(v)])) as T;
  }
  return value as T;
}
type Pool = Parameters<typeof outcome>[0]["states"]["guard"];
const live = revive<{
  reserves: { tUSTRY: Reserve; CETES: Reserve }; positions: Positions; prices: { tUSTRY: bigint; CETES: bigint };
  accepted: bigint; refused: bigint;
}>(fixture);
const before = revive<{ naive: Pool; guard: Pool }>(run.positions.before);
const after = revive<{ naive: Pool; guard: Pool }>(run.positions.after);
const CETES = 5_999_259_117_634n;

function valued(pool: Pick<Pool, "reserves">, positions: Positions, tUSTRY: bigint, cetes = CETES) {
  return positionData(positions, [
    { reserve: pool.reserves.tUSTRY, price: tUSTRY }, { reserve: pool.reserves.CETES, price: cetes },
  ]);
}

it("puts the largest healthy loan exactly where the testnet pool does", () => {
  const { d_rate } = live.reserves.CETES.data;
  const withLoan = (amount: bigint) => {
    const minted = (amount * 10n ** 12n + d_rate - 1n) / d_rate;
    return healthy(valued(live, { ...live.positions, liabilities: { 1: live.positions.liabilities[1] + minted } },
      live.prices.tUSTRY, live.prices.CETES));
  };
  expect(live.refused - live.accepted).toBe(1n);
  expect(withLoan(live.accepted)).toBe(true);
  expect(withLoan(live.refused)).toBe(false);
  expect(refusal(fixture.refusal)).toEqual({ error: "Error(Contract, #1205)", name: "InvalidHf" });
});

it("allows the attack loan only at the pumped price", () => {
  const amount = borrowable(before.naive.reserves.CETES);
  expect(amount).toBe(95n * token);
  const loan: Positions = { collateral: { 0: attackCollateral }, liabilities: { 1: amount }, supply: {} };
  const pumped = scale * BigInt(ownTrade.price.n) / BigInt(ownTrade.price.d);
  expect(healthy(valued(before.naive, loan, scale))).toBe(false);
  expect(healthy(valued(before.naive, loan, pumped))).toBe(true);
  expect(badDebt(valued(before.naive, loan, scale))).toBeGreaterThan(0n);
  // 1 / (0.9 * 0.9). The thin-pump scenario's 1.20 would not hurt this pool.
  expect(breakEven(scale, before.naive.reserves.tUSTRY, before.naive.reserves.CETES)).toBe(123_456_790_123_456n);
  expect(borrowable(after.naive.reserves.CETES)).toBe(0n);
});

it("treats a position without debt as healthy and without loss", () => {
  const data = valued(before.guard, before.guard.attacker, scale);
  expect(data).toMatchObject({ collateralRaw: scale, liabilityRaw: 0n });
  expect(healthy(data)).toBe(true);
  expect(healthFactor(data)).toBeUndefined();
  expect(badDebt(data)).toBe(0n);
});

it("requires Blend's 100k product constant before a pool can lend", () => {
  expect(backstopThreshold({ blnd: 100_000n * token, usdc: 100_000n * token })).toBe(token);
  expect(backstopThreshold({ blnd: 99_999n * token, usdc: 100_000n * token })).toBeLessThan(token);
});

it("recomputes the recorded gain and loss from the recorded positions", () => {
  const none = { tUSTRY: 0n, tUSDC: 0n, CETES: 0n };
  const result = outcome({
    prices: { tUSTRY: scale, CETES }, states: after, walletBefore: none,
    walletAfter: { tUSTRY: 8n * token, tUSDC: -91_400_000n, CETES: 95n * token },
  });
  const { capital, ...recorded } = run.result;
  expect(result).toEqual(recorded);
  expect(result.attacker.netUsd).toBe("4.55929616175230");
  expect(capital).toEqual({ asks: "9.1400000", ownTrade: "1.0000000", total: "10.1400000" });
  expect(result.naive.lenderLossUsd).toBe("4.69930694842020");
  expect(result.guard.lenderLossUsd).toBe("0.00000000000000");
});

it("keeps the run record shape and names the one failed transaction", () => {
  expect(run).toMatchObject({ scenario: "blend-pool", network: "testnet", status: "complete", step: "done", cleanupErrors: [] });
  expect(recordPath({ scenario: "blend-pool", startedAt: run.startedAt })).toBe("runs/blend-pool-1797904887227.json");
  expect(run.pools).toEqual(deployment.blend.pools);
  expect([run.guard.before.state, run.guard.after.state, run.guard.restored.state]).toEqual(["Normal", "Halt", "Normal"]);
  expect(run.transactions.every(t => /^[a-f0-9]{64}$/.test(t.hash))).toBe(true);
  expect(run.observations.horizon).toEqual({ found: run.transactions.length, failed: ["attacker borrow refused guard"] });
  expect(run.transactions.find(t => t.step === "attacker borrow refused guard")?.hash)
    .toBe(run.reactions["guard.borrow"].transaction.hash);
});

it("shows that only the attacker's accounts touched the order book until the loan was refused", () => {
  const { books, maker, wallets, oraclesDuringAttack } = run.observations;
  expect([books.before, books.restored].map(b => b.asks.map(a => [a.price, a.amount])))
    .toEqual(Array(2).fill([["1.0100000", "4.0000000"], ["1.0200000", "5.0000000"]]));
  expect([books.swept, books.waited, books.bought].map(b => b.asks)).toEqual([[], [], []]);
  expect(books.offered.asks).toMatchObject([{ price: "10.0000000", amount: "0.1000000" }]);
  expect(oraclesDuringAttack.naive.tUSTRY.price).toBe(String(10n * scale));
  // The maker's key only signed the reporter's two feed updates.
  const feeds = run.transactions.filter(t => ["agent set_sdex", "agent set_mock_secondary"].includes(t.step)).slice(0, 2);
  expect(maker.operations.map(o => o.hash).sort()).toEqual(feeds.map(t => t.hash).sort());
  const steps = run.transactions.map(t => t.step);
  expect(steps.indexOf("cleanup maker posts its asks again")).toBe(steps.indexOf("attacker borrow refused guard") + 1);
  expect(wallets.start).toHaveLength(2);
});

it("keeps the pair of the earlier run in the deployment file", () => {
  expect(deployment.blend.earlierPools).toEqual([earlier.pools]);
});

it("shows that the guard's empty price caused the refusal", () => {
  const events = fixture.refusedDiagnostics.map(e => xdr.DiagnosticEvent.fromXdr(e, "base64"));
  const steps = trace(events);
  expect(steps).toEqual(run.reactions["guard.borrow"].transaction.trace);
  expect(steps.at(-2)).toEqual({ call: "lastprice", returned: null });
  expect(steps.at(-1)?.error).toBe("Error(WasmVm, InvalidAction)");
  expect(refusal("submit: HostError: Error(WasmVm, InvalidAction)")).toEqual({
    error: "Error(WasmVm, InvalidAction)", name: "Trap",
  });
  expect(refusal("HostError: Error(Contract, #1210)").name).toBe("InvalidPrice");
  expect(() => refusal(new Error("fetch failed"))).toThrow("Not a contract refusal");
});

it("derives the backstop address the factory was given before the backstop existed", () => {
  expect(customContractId(deployment.blend.publicKeys.blendAdmin, sha256("rwa-oracle-guard backstop")))
    .toBe(deployment.blend.backstop);
});

it("encodes Blend's request type", () => {
  const user = run.accounts.attacker;
  const args = submitArgs(user, [{ type: "borrow", asset: deployment.blend.borrowable, amount: 1n }]);
  expect(scValToNative(args[3])).toEqual([{ address: deployment.blend.borrowable, amount: 1n, request_type: 4 }]);
});
