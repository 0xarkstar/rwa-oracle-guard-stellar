import { Operation, scValToNative, xdr } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { recordPath } from "../src/attack/record.js";
import { pumpOperations } from "../src/attack/testnet.js";
import { customContractId, sha256, submitArgs } from "../src/blend/chain.js";
import {
  backstopThreshold, badDebt, borrowable, breakEven, healthFactor, healthy, positionData, type Positions, type Reserve,
} from "../src/blend/math.js";
import { attackCollateral, pumpPrice } from "../src/blend/plan.js";
import { refusal, trace } from "../src/blend/refusal.js";
import { outcome } from "../src/blend/result.js";
import { scale, token } from "../src/deploy/plan.js";
import deployment from "../../deployments/testnet.json" with { type: "json" };
import run from "../../runs/blend-pool-1797901026603.json" with { type: "json" };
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
  const pumped = scale * BigInt(pumpPrice.n) / BigInt(pumpPrice.d);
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
    walletAfter: { tUSTRY: -9n * token / 10n, tUSDC: -token, CETES: 95n * token },
  });
  expect(result).toEqual(run.result);
  expect(result.naive.lenderLossUsd).toBe("4.69930694842020");
  expect(result.guard.lenderLossUsd).toBe("0.00000000000000");
});

it("keeps the run record shape and names the one failed transaction", () => {
  expect(run).toMatchObject({ scenario: "blend-pool", network: "testnet", status: "complete", step: "done", cleanupErrors: [] });
  expect(recordPath({ scenario: "blend-pool", startedAt: run.startedAt })).toBe("runs/blend-pool-1797901026603.json");
  expect(run.pools).toEqual(deployment.blend.pools);
  expect([run.guard.before.state, run.guard.after.state, run.guard.restored.state]).toEqual(["Normal", "Halt", "Normal"]);
  expect(run.transactions.every(t => /^[a-f0-9]{64}$/.test(t.hash))).toBe(true);
  expect(run.observations.horizon).toEqual({ found: run.transactions.length, failed: ["attacker borrow refused guard"] });
  expect(run.transactions.find(t => t.step === "attacker borrow refused guard")?.hash)
    .toBe(run.reactions["guard.borrow"].transaction.hash);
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

it("encodes Blend's request type and buys once at the pumped price", () => {
  const user = run.accounts.attacker;
  const args = submitArgs(user, [{ type: "borrow", asset: deployment.blend.borrowable, amount: 1n }]);
  expect(scValToNative(args[3])).toEqual([{ address: deployment.blend.borrowable, amount: 1n, request_type: 4 }]);
  const ask = { amount: "5", id: "1", price_r: { n: 101, d: 100 } };
  const [, buy] = pumpOperations([ask], user, deployment.publicKeys.issuer, pumpPrice)
    .map(op => Operation.fromXdrObject(op));
  expect(buy).toMatchObject({ type: "pathPaymentStrictReceive", sendMax: "1.0000000", destAmount: "0.1000000" });
});
