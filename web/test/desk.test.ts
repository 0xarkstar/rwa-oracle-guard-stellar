import { rpc, scValToNative } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attack, checkAttack, decodeOutcome, deskOf, interest, lendShare, limitAt, loadDesk, recordedTry, recordedRuns, requestFor, survivedBoth, type Board, type Desk, type StoredOutcome } from "../src/data/desk";
import { deployment, deskRecords } from "../src/data/deployment";
import { borrow, checkLoan, debtOpen, readPosition, Refused, repay, returned, type LoanStep, type Visit } from "../src/data/loan";
import { runs } from "../src/data/runs";
import { TestnetError } from "../src/data/visitor";
import { deployed, deskChain, fallRecord, outcome, prices, record, token, unit } from "./fixtures/desk.mjs";

const now = 1_800_000_000, desk = deployed as Desk;
let chain: ReturnType<typeof deskChain>, server: rpc.Server, clock: ReturnType<typeof setInterval>;

// The real RPC client of the SDK against the fixture, so encoding and decoding are the page's own.
function start(options = {}) {
  chain = deskChain(now, options);
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.startsWith("https://friendbot.stellar.org/")) {
      chain.friendbot++;
      return new Response("{}", { status: chain.mode === "faucet-limit" ? 429 : 200 });
    }
    if (chain.down) throw new TypeError("Failed to fetch");
    const { id, method, params } = await request.json();
    return Response.json({ jsonrpc: "2.0", id, result: chain.answer(method, params) });
  }));
  server = new rpc.Server(deployment.rpcUrl);
}
beforeEach(() => {
  // Waiting takes no real time: the clock moves on whenever the page has nothing else to do.
  const { setInterval } = globalThis;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  clock = setInterval(() => void vi.advanceTimersByTimeAsync(500), 2);
  start();
});
afterEach(() => {
  clearInterval(clock);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const board = async (): Promise<Board> => {
  const answer = await loadDesk(desk, server);
  if (!answer.ok) throw new Error(answer.reason);
  return answer.value;
};
const calls = () => chain.sent.map((t: { name: string }) => t.name);
const failure = (work: Promise<unknown>) => work.then(() => { throw new Error("did not fail"); }, e => e);

it("has a desk only once it is deployed completely", () => {
  expect(deskOf(undefined)).toBeNull();
  expect(deskOf({ ...deployed, complete: false })).toBeNull();
  expect(deskOf(deployed)).toEqual(deployed);
});

it("decodes an answer, also from the text of a record", () => {
  const o = decodeOutcome(outcome(unit / 2n) as StoredOutcome);
  expect(o).toMatchObject({
    story: "fall", attackPrice: unit / 2n, worth: 60_000n * token, market: { price: prices.market, timestamp: 1797943820 },
    pools: { market: { price: unit / 2n, paid: 0n, refusal: 1205 }, value: { price: prices.value, refusal: null }, both: { price: null, paid: 0n, refusal: 0 } },
    guards: { market: { state: "Normal", reasons: [] }, both: { state: "Halt", reasons: ["NAV_DEVIATION", "FALLBACK_PRICE"] } },
    honestLoan: { paid: 0n, refusal: 0 },
  });
});

it("shows only a complete record of the deployed desk", () => {
  expect(recordedTry([{ run: record }], deployed.desk)).toMatchObject({ hash: "0d".repeat(32), outcome: { story: "high" }, cash: { both: 2_000_000n * token } });
  // The newest record can be the fall. The page still opens with the false price.
  expect(recordedTry([{ run: record }, { run: fallRecord }], deployed.desk)?.hash).toBe("0d".repeat(32));
  expect(recordedTry([{ run: record }], "another desk")).toBeNull();
  expect(recordedTry([{ run: { ...record, status: "failed" } }, { run: { scenario: "thin-pump" } }], deployed.desk)).toBeNull();
});

it("claims that both stories are survived only when the records show it", () => {
  const both = [{ run: record }, { run: fallRecord }], paid = { price: String(10n * unit), paid: String(950_000n * token), refusal: null };
  expect(survivedBoth(both, deployed.desk)).toBe(true);
  expect(survivedBoth([{ run: record }], deployed.desk)).toBe(false);
  expect(survivedBoth(both, "another desk")).toBe(false);
  const [found] = record.attacks, worse = { ...record, attacks: [{ ...found, outcome: { ...found.outcome, both_pool: paid } }] };
  expect(survivedBoth([...both, { run: worse }], deployed.desk)).toBe(false);
});

it("reads prices, limits and the waiting time from the contracts", async () => {
  const b = await board();
  expect(b).toMatchObject({
    now, market: { price: prices.market, timestamp: now - 180 }, value: { price: prices.value }, price: prices.market, stale: null,
    guard: { state: "Normal", reasons: [] }, marketAgeSecs: 1_800, valueAgeSecs: 345_600, nearBps: 50, haltBps: 300, waitSecs: 7_200, windowSecs: 3_000, dropBps: 1_000, deskCollateral: 120_000n * token,
    cash: { market: 2_000_000n * token },
  });
  expect(lendShare(b)).toBeCloseTo(0.81);
  expect(limitAt(b, 100n * token, b.price!)).toBe(877_201_787n);
  expect(interest(b.loan)).toBeCloseTo(0.005);
});

it("counts a copy that is too old as no price, although the pool still holds one", async () => {
  chain.market = { price: prices.market, timestamp: now - 1_801 };
  expect(await board()).toMatchObject({ stale: "market", price: null });
  start({ value: { price: prices.value, timestamp: now - 345_601 } });
  expect(await board()).toMatchObject({ stale: "value", price: null });
});

it("says when testnet or a contract does not answer", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
  expect(await loadDesk(desk, server)).toMatchObject({ ok: false });
});

it("follows Blend's three-part interest curve", async () => {
  const { loan } = await board(), at = (used: bigint) => interest({ ...loan, data: { ...loan.data, d_supply: used * 20_000n * token } });
  expect([40n, 80n, 95n, 100n].map(at).map(x => Number(x.toFixed(4)))).toEqual([0.03, 0.055, 0.155, 1.155]);
});

it("predicts the loan that the contract asks for", async () => {
  const b = await board();
  for (const price of ["0.5", "1", "1.06", "1.086", "1.10", "10", "107"].map(p => BigInt(Math.round(Number(p) * 1000)) * unit / 1000n)) {
    expect(requestFor(b, price).asked).toBe(BigInt(outcome(price).asked));
  }
  expect([107n * unit, 10n * unit, unit / 2n].map(price => requestFor(b, price).capped)).toEqual([true, false, false]);
});

it.each([["high", "10", 10n * unit], ["fall", "0.5", unit / 2n]] as const)("sends one attack, story %s, from a new account", async (story, text, price) => {
  const steps: string[] = [], found = await attack(desk, text, step => steps.push(step), server), [sent] = chain.sent;
  expect(steps).toEqual(["funding", "simulating", "sending", "confirming"]);
  expect(chain.sent).toHaveLength(1);
  expect(chain.friendbot).toBe(1);
  expect([sent.id, sent.name]).toEqual([deployed.desk, "attack"]);
  expect(scValToNative(sent.args[0])).toEqual(["Market"]);
  expect(found.outcome.story).toBe(story);
  expect(found).toEqual({ hash: sent.hash, outcome: decodeOutcome(outcome(price, { ts: now }) as StoredOutcome), cash: null });
});

it("tells a try that the contract could not take back from a failure", async () => {
  start({ unrestored: true });
  expect(await failure(attack(desk, "1.09", undefined, server))).toMatchObject({ problem: "unrestored" });
  expect(chain.sent).toHaveLength(0);
});

it("reads the committed records of the deployed desk", () => {
  const found = recordedRuns(runs, deskOf(deskRecords[0])!.desk)!;
  expect(found.tries.map(t => [t.hash.slice(0, 8), t.outcome.story])).toEqual([["f8ad6c74", "high"], ["2e320aca", "fall"]]);
  expect(found.loan).toMatchObject({ taken: expect.stringMatching(/^7db4e3b1/), repaid: expect.stringMatching(/^3d8b0d44/) });
  expect(survivedBoth(runs, deployed.desk)).toBe(true);
});

it("finds a late answer without sending again", async () => {
  start({ mode: "late" });
  const { pending } = await failure(attack(desk, "10", undefined, server)) as TestnetError;
  chain.mode = "answers";
  expect((await checkAttack(pending!, server)).outcome.story).toBe("high");
  expect(chain.sent).toHaveLength(1);
});

it("borrows, shows the position and pays everything back", async () => {
  const visit: Visit = {}, steps: LoanStep[] = [];
  await borrow(desk, visit, step => steps.push(step), server);
  expect(steps).toEqual(["account", "collateral", "loan"]);
  expect(calls()).toEqual(["changeTrust", "claim", "submit"]);
  expect(chain.sent[0].tx.operations.map((o: { line: { code: string; issuer: string } }) => [o.line.code, o.line.issuer])).toEqual([["dUSTRY", deployed.admin], ["dUSD", deployed.admin]]);
  expect(chain.sent[2].id).toBe(deployed.pools.both);
  expect(await readPosition(desk, visit, await board(), server)).toEqual({ collateral: 100n * token, debt: 50n * token + 1n });
  expect(await repay(desk, visit, server)).toBe(100n * token);
  expect(chain.account).toMatchObject({ supplied: 0n, owed: 0n });
  expect(visit.repaid).toBe(chain.sent[3].hash);
  // Another loan uses the same account and gets fresh prices instead of more tokens.
  await borrow(desk, visit, undefined, server);
  expect(calls().slice(4)).toEqual(["sync", "submit"]);
  expect(chain.friendbot).toBe(1);
  expect(visit.repaid).toBeUndefined();
});

it("tells a refusal from a failure and keeps the account for the next try", async () => {
  chain.market = { price: 104_020_000_000_000n, timestamp: now - 60 };
  const visit: Visit = {};
  expect(await failure(borrow(desk, visit, undefined, server))).toEqual(new Refused(null));
  expect(calls()).toEqual(["changeTrust", "claim"]);
  chain.market = { price: prices.market, timestamp: now };
  await borrow(desk, visit, undefined, server);
  expect(calls()).toEqual(["changeTrust", "claim", "sync", "submit"]);
});

it("names a loan that failed on chain", async () => {
  chain.fails = "submit";
  const visit: Visit = {}, error = await failure(borrow(desk, visit, undefined, server)) as TestnetError;
  // The second one comes from a fresh test run.
  expect(calls()).toEqual(["changeTrust", "claim", "submit", "submit"]);
  expect(error).toMatchObject({ problem: "failed", hash: chain.sent[3].hash });
  expect([visit.claimed, visit.loan]).toEqual([true, undefined]);
});

it("checks a loan without an answer and sends nothing", async () => {
  const visit: Visit = {};
  await borrow(desk, visit, step => { if (step === "loan") chain.mode = "late"; }, server).catch(() => {});
  expect(visit.pending?.step).toBe("loan");
  chain.mode = "ledger-waits";
  expect(await failure(checkLoan(visit, server))).toMatchObject({ problem: "timeout" });
  chain.mode = "answers";
  expect(await checkLoan(visit, server)).toBe("loan");
  expect([visit.pending, visit.loan, chain.sent.length]).toEqual([undefined, chain.sent[2].hash, 3]);
});

it("does not send an expired step's number twice", async () => {
  const visit: Visit = {};
  await borrow(desk, visit, step => { if (step === "loan") chain.mode = "late"; }, server).catch(() => {});
  expect(await failure(checkLoan(visit, server))).toMatchObject({ problem: "expired" });
  expect(visit.pending).toBeUndefined();
  expect(visit.loan).toBeUndefined();
});

it("reports a faucet limit and sends nothing", async () => {
  start({ mode: "faucet-limit" });
  expect(await failure(borrow(desk, {}, undefined, server))).toMatchObject({ problem: "friendbot-limit" });
  expect(chain.sent).toHaveLength(0);
});

const opened = async () => {
  const visit: Visit = {};
  await borrow(desk, visit, undefined, server);
  return visit;
};

it("knows that a loan is repaid although every request after the repayment fails", async () => {
  const visit = await opened();
  chain.cutAfter = ["getTransaction", 4];
  expect(await repay(desk, visit, server)).toBeNull();
  expect(visit.repaid).toBe(chain.sent[3].hash);
  expect(await returned(desk, visit, server)).toBeNull();
});

it("learns from the pool that a repayment without an answer went through", async () => {
  const visit = await opened();
  chain.lostAt = "submit";
  expect(await failure(repay(desk, visit, server))).toMatchObject({ problem: "timeout" });
  expect([visit.repaid, visit.pending?.step]).toEqual([undefined, "repay"]);
  expect(await debtOpen(desk, visit, server)).toBe(false);
  expect([visit.repaid, visit.pending]).toEqual([chain.sent[3].hash, undefined]);
  expect(await returned(desk, visit, server)).toBe(100n * token);
  expect(chain.sent).toHaveLength(4);
});

it("learns from the pool that a loan without an answer went through", async () => {
  const visit: Visit = {};
  chain.lostAt = "submit";
  expect(await failure(borrow(desk, visit, undefined, server))).toMatchObject({ problem: "timeout" });
  expect(await debtOpen(desk, visit, server)).toBe(true);
  expect([visit.loan, visit.pending]).toEqual([chain.sent[2].hash, undefined]);
});

it("keeps waiting for a loan or a repayment that the pool has not booked", async () => {
  const visit: Visit = {};
  chain.lateAt = "submit";
  await failure(borrow(desk, visit, undefined, server));
  expect(await debtOpen(desk, visit, server)).toBe(false);
  expect([visit.loan, visit.pending?.step]).toEqual([undefined, "loan"]);
  chain.lateAt = undefined;
  await checkLoan(visit, server);
  chain.lateAt = "submit";
  await failure(repay(desk, visit, server));
  expect(await debtOpen(desk, visit, server)).toBe(true);
  expect([visit.repaid, visit.pending?.step]).toEqual([undefined, "repay"]);
});

it("does not know about the loan while testnet is silent", async () => {
  const visit = await opened();
  chain.down = true;
  expect(await failure(repay(desk, visit, server))).toMatchObject({ problem: "network" });
  expect(await debtOpen(desk, visit, server)).toBeUndefined();
  expect(chain.sent).toHaveLength(3);
});
