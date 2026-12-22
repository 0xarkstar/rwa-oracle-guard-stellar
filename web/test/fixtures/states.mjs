// Answers of the testnet RPC for the page at several moments of the same guard.
// "now" is the capture in testnet.json. The others show the guard at an earlier time, or one part of it
// changed as a run record or a contract event reports it, so none of them is the present condition.
import { readFileSync } from "node:fs";
import {
  Address, Contract, scValToNative, SorobanDataBuilder, TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";

const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const captured = json("testnet.json");
const deployment = json("../../../deployments/testnet.json");
const pump = json("../../../runs/thin-pump-1797720492787.json");
const stale = json("../../../runs/stale-nav-1797725196371.json");
export const rpcUrl = deployment.rpcUrl;

const symbol = s => xdr.ScVal.scvSymbol(s);
const u32 = xdr.ScVal.scvU32, u64 = n => xdr.ScVal.scvU64(BigInt(n)), i128 = n => {
  const v = BigInt(n);
  return xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: v >> 64n, lo: BigInt.asUintN(64, v) }));
};
const optional = n => n === null ? xdr.ScVal.scvVoid() : i128(n);
const map = fields => xdr.ScVal.scvMap(Object.keys(fields).sort().map(key => new xdr.ScMapEntry({ key: symbol(key), val: fields[key] })));
const report = r => map({
  state: xdr.ScVal.scvVec([symbol(typeof r.state === "string" ? r.state : r.state[0])]), reasons: u32(r.reasons),
  price: i128(r.price), nav_usd: optional(r.nav_usd), median: optional(r.median),
  sources_fresh: u32(r.sources_fresh), sources_total: u32(r.sources_total), timestamp: u64(r.timestamp),
});

const ids = { tUSTRY: deployment.assets.tUSTRY.sacId, CETES: deployment.etherfuseSandbox.assets.CETES.sacId, XLM: "XLM" };
const assetVal = code => xdr.ScVal.scvVec(code === "XLM" ? [symbol("Other"), symbol("XLM")]
  : [symbol("Stellar"), Address.fromString(ids[code]).toScVal()]);
const key = (contract, name, arg) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: new Contract(contract).address().toScAddress(), key: xdr.ScVal.scvVec([symbol(name), arg]),
  durability: xdr.ContractDataDurability.persistent,
})).toXdr("base64");
const guardKey = (name, code) => key(deployment.contracts.guard, name, assetVal(code));

const read = entry => xdr.LedgerEntryData.fromXdr(entry.xdr, "base64").contractData.val;
// The same ledger entry with another value.
function write(entries, name, val, like = name) {
  const { contractData } = xdr.LedgerEntryData.fromXdr(entries[like].xdr, "base64");
  const { contractData: { key } } = xdr.LedgerKey.fromXdr(name, "base64");
  const data = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ...contractData, key, val }));
  entries[name] = { ...entries[like], key: name, xdr: data.toXdr("base64") };
}
const field = (val, name, value) => xdr.ScVal.scvMap(val.map.map(e =>
  scValToNative(e.key) === name ? new xdr.ScMapEntry({ key: e.key, val: value }) : e));

// Read-only `evaluate` answers and stored NAV times, read from testnet at 2026-12-22 00:33 UTC.
const nav = { tUSTRY: ["100000000000000", 1797726646], CETES: ["118990708418411", 1797717921] };
const checks = {
  tUSTRY: { state: "Halt", reasons: 16642, price: "100025000000000", nav_usd: "100000000000000", median: null, sources_fresh: 0, sources_total: 2, timestamp: 1797899400 },
  CETES: { state: "Caution", reasons: 32, price: "5986020064305", nav_usd: "5956238869956", median: "6003100000000", sources_fresh: 1, sources_total: 1, timestamp: 1797899400 },
  XLM: { state: "Normal", reasons: 0, price: "11124932597113", nav_usd: null, median: "11124932597113", sources_fresh: 2, sources_total: 2, timestamp: 1797899400 },
};

function at(now, { tUSTRY, navTs, challenges } = {}) {
  const entries = structuredClone(captured.entries);
  for (const [code, [price, ts]] of Object.entries(nav)) {
    write(entries, guardKey("Nav", code), map({ price: i128(price), low: i128(price), high: i128(price),
      timestamp: u64(code === "tUSTRY" ? navTs ?? ts : ts) }), guardKey("Latest", code));
  }
  const simulations = {};
  for (const code of Object.keys(ids)) {
    const latest = guardKey("Latest", code), history = guardKey("History", code);
    const rounds = read(entries[history]).vec.filter(r => Number(scValToNative(r).timestamp) <= now);
    const last = scValToNative(rounds.at(-1)), stored = scValToNative(read(entries[latest]));
    // An earlier round keeps its own price. These assets had one agreed price then, so it is the median too.
    let current = last.timestamp === stored.timestamp ? stored
      : { ...stored, state: last.state, reasons: last.reasons, price: last.price, median: last.price, timestamp: last.timestamp };
    if (code === "tUSTRY" && tUSTRY) {
      current = tUSTRY;
      const halted = tUSTRY.state === "Halt";
      rounds[rounds.length - 1] = map({ price: i128(halted ? 0 : tUSTRY.price), state: xdr.ScVal.scvVec([symbol(tUSTRY.state)]),
        reasons: u32(tUSTRY.reasons), timestamp: u64(tUSTRY.timestamp) });
    }
    write(entries, latest, report(current));
    write(entries, history, xdr.ScVal.scvVec(rounds));
    simulations[ids[code]] = report(now >= checks.tUSTRY.timestamp ? checks[code] : current).toXdr("base64");
  }
  if (challenges !== undefined) {
    const instance = Object.keys(entries).find(name => read(entries[name]).type === "scvContractInstance");
    const { executable, storage } = read(entries[instance]).instance;
    write(entries, instance, xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable, storage: storage.map(e => scValToNative(e.key)[0] === "LastId"
        ? new xdr.ScMapEntry({ key: e.key, val: u64(challenges) }) : e),
    })));
    const record = key(deployment.contracts.challenge, "Record", u64(1));
    write(entries, record, field(read(entries[record]), "phase", xdr.ScVal.scvVec([symbol("Open")])));
  }
  return { now, entries, simulations };
}

export const states = {
  now: at(captured.capturedAt),
  live: at(1797732240),
  // The run cut the allowed NAV age to 120 s; the stored limit in the capture is the restored one.
  caution: at(1797725630, { tUSTRY: stale.guard.after, navTs: 1797725231 }),
  halt: at(1797721250, { tUSTRY: { ...pump.guard.after, reasons: 16420 }, navTs: 1797720516, challenges: 0 }),
  open: at(1797721275, { tUSTRY: pump.guard.after, navTs: 1797720516, challenges: 1 }),
};

const transactionData = new SorobanDataBuilder().build().toXdr("base64");
const retention = { oldestLedger: 6254647, latestLedger: 6375606 };

// One JSON-RPC result, in the shape the RPC gives it.
export function answer(state, method, params) {
  switch (method) {
    case "getHealth": return { status: "healthy", ledgerRetentionWindow: 120960, ...retention };
    case "getLedgerEntries":
      return { entries: params.keys.flatMap(name => state.entries[name] ?? []), latestLedger: retention.latestLedger };
    case "getEvents": {
      const all = captured.events[params.filters[0].topics[0][1]] ?? [];
      const events = all.filter(e => Date.parse(e.ledgerClosedAt) / 1000 <= state.now);
      return { events, ...retention, cursor: `${BigInt(retention.latestLedger) << 32n}-0` };
    }
    case "simulateTransaction": {
      const { args } = TransactionBuilder.fromXDR(params.transaction, deployment.networkPassphrase).operations[0].func.invokeContract;
      const [, id] = scValToNative(args[0]);
      return { latestLedger: retention.latestLedger, minResourceFee: "1", transactionData, events: [],
        results: [{ auth: [], xdr: state.simulations[id] }] };
    }
    default: throw new Error("Unexpected RPC method " + method);
  }
}
