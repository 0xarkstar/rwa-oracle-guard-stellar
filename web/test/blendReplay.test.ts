import { expect, it } from "vitest";
import { blendReplay, isBlendReplay } from "../src/data/blendReplay";
import { chainEvents } from "../src/data/chainEvents";
import { replays } from "../src/data/replay";
import { runs, type Run } from "../src/data/runs";
import times from "../src/data/tx-times.json";

const replay = replays.find(isBlendReplay)!;
const { path, run } = runs.find(r => r.run.scenario === "blend-pool")!;
const step = (hash: string) => replay.steps.find(s => s.tx?.startsWith(hash))!;

it("tells the Blend story in time order", () => {
  expect(replay.path).toBe("runs/blend-pool-1797901026603.json");
  const times = replay.steps.map(s => s.ts);
  expect(times).toEqual([...times].sort((a, b) => a - b));
  const story = [
    "Lender funds the guarded Blend pool", "Lender funds the naive Blend pool",
    "Attacker puts collateral in the guarded pool", "Attacker puts collateral in the naive pool",
    "Both pools read: same balances and settings, different oracle", "Attacker buys at a premium on the thin market",
    "Agent copies the SDEX price to the naive feed", "Agent's market report makes the guard halt",
    "Naive pool pays out the loan", "Guarded pool refuses the same loan",
    "Agent's market report returns the guard to Normal", "Guarded pool makes an honest loan",
  ];
  const at = story.map(title => replay.steps.findIndex(s => s.title === title));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(new Set(replay.steps.map(s => s.tx)).size).toBe(replay.steps.length);
});

it("gives the key steps their ledger, transaction, lane and facts", () => {
  expect(step("2ba66f02")).toMatchObject({ lane: "guard", ledger: 6375455, phase: "setup", facts: { "Deposit (CETES)": "100" } });
  expect(step("e97b3992")).toMatchObject({ lane: "naive", facts: { "Deposit (CETES)": "100" } });
  expect(step("24e943b1")).toMatchObject({ lane: "attacker", ledger: 6375501, phase: "run", facts: { "Collateral (tUSTRY)": "1" } });
  expect(step("58400d7e")).toMatchObject({ lane: "attacker", facts: { "Collateral (tUSTRY)": "1" } });
  expect(replay.steps.find(s => s.tx === null)).toMatchObject({ ledger: null, facts: {
    "CETES in each pool": "100", "tUSTRY in each pool": "1", "Collateral factor": "90%", "Liability factor": "90%",
  } });
  expect(step("ebff119f")).toMatchObject({ lane: "attacker", facts: { "Trade price (tUSDC)": "10.00" } });
  expect(step("f1a748d9")).toMatchObject({ lane: "watcher", facts: { Asset: "tUSTRY", Price: "10.00" } });
  expect(step("e8b34287")).toMatchObject({
    lane: "naive", ledger: 6375518, facts: { "Oracle price": "10.00", "Loan (CETES)": "95", "Left in pool (CETES)": "5" },
  });
  expect(step("825164e4")).toMatchObject({ lane: "guard", ledger: 6375519, facts: {
    Transaction: "failed", "Oracle price": "none", Error: "Error(WasmVm, InvalidAction)",
    "Requested (CETES)": "95", "Left in pool (CETES)": "100",
  } });
  expect(step("0e5efd02")).toMatchObject({ lane: "guard", ledger: 6375596, phase: "run", facts: { "Loan (CETES)": "5" } });
});

it("puts the halt and the recovery on the transactions whose events show them", () => {
  const changes = chainEvents.filter(e => e.event === "state_changed" && replay.steps.some(s => s.tx === e.tx));
  expect(changes.map(e => e.tx.slice(0, 8))).toEqual(["d317c06b", "41f70918"]);
  for (const { tx, ledger, ts } of changes) {
    expect((times as Record<string, unknown>)[tx]).toEqual({ ledger, ts });
  }
  // The events carry no price.
  expect(step("d317c06b")).toMatchObject({
    title: "Agent's market report makes the guard halt", lane: "guard", ledger: 6375509, facts: { "Oracle price": "none" },
    guard: { state: "Halt", reasons: ["DISPERSION", "NAV_DEVIATION", "FALLBACK_PRICE"], price: null, roundTs: 1797901200 },
  });
  expect(step("41f70918")).toMatchObject({
    title: "Agent's market report returns the guard to Normal", lane: "guard", ledger: 6375583,
    guard: { state: "Normal", reasons: [], price: null, roundTs: 1797901500 },
  });
  // Later refreshes repeat the state and claim no change.
  expect(step("13438c04")).toMatchObject({
    title: "Agent has the guard store a round", lane: "watcher",
    guard: { state: "Halt", reasons: ["DISPERSION", "NAV_DEVIATION", "FALLBACK_PRICE"], median: "5.50025" },
  });
  expect(step("788787e2")).toMatchObject({ title: "Agent has the guard store a round", guard: null });
  expect(step("dfdfbcb0")).toMatchObject({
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
    attacker: {
      gained: { amount: "95", token: "CETES" },
      spent: [{ amount: "0.9", token: "tUSTRY" }, { amount: "1", token: "tUSDC" }],
      net: { amount: "3.7992961617523", token: "USD" },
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
  expect(replay.outcome.challenges).toEqual([{ id: "4", kind: "ThinMarket", status: "Accepted", bond: "20", reward: "5" }]);
  for (const hash of ["09c93e4d", "253a275b", "4e25cde5"]) expect(step(hash)).toBeUndefined();
  // 40 recorded, less three old ones, plus two deposits and one read.
  expect(replay.steps).toHaveLength(40);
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
