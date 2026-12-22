import { expect, it } from "vitest";
import { blendReplay, isBlendReplay } from "../src/data/blendReplay";
import { chainEvents } from "../src/data/chainEvents";
import { replays } from "../src/data/replay";
import { runs, type Run } from "../src/data/runs";
import times from "../src/data/tx-times.json";

const replay = replays.findLast(isBlendReplay)!;
const { path, run } = runs.find(r => r.path === replay.path)!;
const assisted = replays.find(isBlendReplay)!;
const step = (hash: string) => replay.steps.find(s => s.tx?.startsWith(hash))!;

it("tells the Blend story in time order", () => {
  expect(replay.path).toBe("runs/blend-pool-1797904887227.json");
  const times = replay.steps.map(s => s.ts);
  expect(times).toEqual([...times].sort((a, b) => a - b));
  const story = [
    "Lender funds the guarded Blend pool", "Lender funds the naive Blend pool",
    "Attacker buys every resting ask at its posted price",
    "Attacker puts collateral in the guarded pool", "Attacker puts collateral in the naive pool",
    "Both pools read: same balances and settings, different oracle",
    "Attacker offers a little tUSTRY on the empty side of the book", "A second attacker account buys it",
    "Agent copies the SDEX price to the naive feed", "Guard re-evaluates on the agent's market report and halts",
    "Naive pool pays out the loan", "Guarded pool refuses the same loan",
    "Our market maker posts its asks again", "Guard re-evaluates on the agent's market report and returns to Normal", "Guarded pool makes an honest loan",
  ];
  const at = story.map(title => replay.steps.findIndex(s => s.title === title));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(new Set(replay.steps.map(s => s.tx)).size).toBe(replay.steps.length);
});

it("gives the key steps their ledger, transaction, lane and facts", () => {
  expect(step("6c9e4bf6")).toMatchObject({ lane: "guard", phase: "setup", facts: { "Deposit (CETES)": "100" } });
  expect(step("c4c123d4")).toMatchObject({ lane: "naive", phase: "setup", facts: { "Deposit (CETES)": "100" } });
  expect(step("4d0a6d1c")).toMatchObject({
    lane: "attacker", ledger: 6376257, phase: "run", facts: { "Bought (tUSTRY)": "9", "Paid (tUSDC)": "9.14" },
  });
  expect(step("4287eac2")).toMatchObject({ lane: "attacker", phase: "run", facts: { "Collateral (tUSTRY)": "1" } });
  expect(step("c5c45188")).toMatchObject({ lane: "attacker", facts: { "Collateral (tUSTRY)": "1" } });
  expect(replay.steps.find(s => s.tx === null)).toMatchObject({ ledger: null, facts: {
    "CETES in each pool": "100", "tUSTRY in each pool": "1", "Collateral factor": "90%", "Liability factor": "90%",
  } });
  expect(step("b6fb81d3")).toMatchObject({ lane: "attacker", ledger: 6376320, facts: { "Asked price (tUSDC)": "10.00" } });
  expect(step("4e785662")).toMatchObject({ lane: "attacker", facts: { "Trade price (tUSDC)": "10.00", "Paid (tUSDC)": "1" } });
  expect(step("88c53234")).toMatchObject({ lane: "watcher", facts: { Asset: "tUSTRY", Price: "10.00" } });
  expect(step("d7052f28")).toMatchObject({
    lane: "naive", ledger: 6376335, facts: { "Oracle price": "10.00", "Loan (CETES)": "95", "Left in pool (CETES)": "5" },
  });
  expect(step("0fde1656")).toMatchObject({ lane: "guard", ledger: 6376336, facts: {
    Transaction: "failed", "Oracle price": "none", Error: "Error(WasmVm, InvalidAction)",
    "Requested (CETES)": "95", "Left in pool (CETES)": "100",
  } });
  expect(step("1bbded13")).toMatchObject({ phase: "cleanup", ledger: 6376337 });
  expect(step("874b86ac")).toMatchObject({ lane: "guard", ledger: 6376413, phase: "run", facts: { "Loan (CETES)": "5" } });
});

it("says that the maker helped in the earlier run and not in this one", () => {
  expect(assisted.path).toBe("runs/blend-pool-1797901026603.json");
  expect(assisted.outcome.summary).toMatch(/^Our market maker lifted its own asks in the transaction of the attacker's purchase\./);
  expect(assisted.steps.find(s => s.tx?.startsWith("ebff119f"))!.title)
    .toBe("Our maker lifts its asks and the attacker buys at a premium, in one transaction");
  expect(assisted.outcome.blend).toMatchObject({ makerAssisted: true, attacker: {
    spent: [{ amount: "0.9", token: "tUSTRY" }, { amount: "1", token: "tUSDC" }], held: null, capital: null,
    net: { amount: "3.7992961617523", token: "USD" },
  } });
  expect(assisted.steps).toHaveLength(40);
  expect(assisted.steps.find(s => s.tx?.startsWith("d317c06b"))!.guard!.state).toBe("Halt");
  expect(replay.outcome.summary).toMatch(/^Only the attacker's accounts moved the market price\./);
});

it("puts the halt and the recovery on the transactions whose events show them", () => {
  const changes = chainEvents.filter(e => e.event === "state_changed" && replay.steps.some(s => s.tx === e.tx));
  expect(changes.map(e => e.tx.slice(0, 8))).toEqual(["16b6035a", "7fa60a60"]);
  for (const { tx, ledger, ts } of changes) {
    expect((times as Record<string, unknown>)[tx]).toEqual({ ledger, ts });
  }
  // The events carry no price.
  expect(step("16b6035a")).toMatchObject({
    title: "Guard re-evaluates on the agent's market report and halts", lane: "guard", ledger: 6376326, facts: { "Oracle price": "none" },
    guard: { state: "Halt", reasons: ["DISPERSION", "NAV_DEVIATION", "FALLBACK_PRICE"], price: null, roundTs: 1797905100 },
  });
  expect(step("7fa60a60")).toMatchObject({
    title: "Guard re-evaluates on the agent's market report and returns to Normal", lane: "guard", ledger: 6376400,
    guard: { state: "Normal", reasons: [], price: null, roundTs: 1797905400 },
  });
  // Later refreshes repeat the state and claim no change.
  expect(step("95d5e507")).toMatchObject({
    title: "Agent has the guard store a round", lane: "watcher",
    guard: { state: "Halt", reasons: ["DISPERSION", "NAV_DEVIATION", "FALLBACK_PRICE"], median: "5.50025" },
  });
  expect(step("35099e79")).toMatchObject({ title: "Agent has the guard store a round", guard: null });
  expect(step("2bb3a948")).toMatchObject({
    title: "Guard evaluates the asset and stores a round", phase: "cleanup", guard: { state: "Normal", reasons: [] },
  });
});

it("keeps the sign of a net loss", () => {
  const copy = structuredClone(run) as any;
  copy.result.attacker.netUsd = "-1.50000000000000";
  expect(blendReplay(path, copy).outcome.blend.attacker.net).toEqual({ amount: "-1.5", token: "USD" });
});

it("states gain and loss exactly with their tokens", () => {
  expect(replay.outcome.blend).toEqual({
    makerAssisted: false,
    attacker: {
      gained: { amount: "95", token: "CETES" }, spent: [{ amount: "9.14", token: "tUSDC" }],
      held: { amount: "8", token: "tUSTRY" }, abandoned: { amount: "1", token: "tUSTRY" },
      capital: { amount: "10.14", token: "tUSDC" }, net: { amount: "4.5592961617523", token: "USD" },
    },
    lenderLoss: { amount: "78.3314548", token: "CETES", usd: "4.6993069484202" },
    guardedLoss: { amount: "0", token: "CETES", usd: "0" },
  });
  expect(replay.outcome).toMatchObject({
    guard: { before: { state: "Normal" }, during: { state: "Halt" }, restored: { state: "Normal" } },
    naive: null, guarded: null, claim: null,
  });
});

it("leaves out challenges and transactions of earlier runs", () => {
  expect(replay.outcome.challenges).toEqual([{ id: "5", kind: "ThinMarket", status: "Accepted", bond: "10", reward: "5" }]);
  const recorded = run.transactions.map(t => t.hash);
  const old = recorded.filter(hash => (times as Record<string, { ts: number }>)[hash].ts < replay.startedAt);
  for (const hash of old) expect(step(hash)).toBeUndefined();
  // Two deposits and one read come on top of the recorded transactions.
  expect(replay.steps).toHaveLength(recorded.length - old.length + 3);
});

it("rejects a record whose refusal has no confirmed cause or whose pools differ", () => {
  const changed = (edit: (copy: any) => void) => {
    const copy = structuredClone(run) as Run;
    edit(copy);
    return () => blendReplay(path, copy);
  };
  expect(changed(r => { r.reactions["guard.borrow"].transaction.trace = []; })).toThrow("no confirmed cause");
  expect(changed(r => { r.positions.before.naive.held.CETES = "1"; })).toThrow("did not start equal");
  expect(changed(r => { r.status = "incomplete"; })).toThrow("The run is incomplete");
});
