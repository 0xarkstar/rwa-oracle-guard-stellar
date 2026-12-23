// The desk on testnet as contracts/desk, collateral_price and the guard answer it, by the rules of their interfaces.
// Prices are the ones read on mainnet on 2026-12-22, so the numbers do not change with the deployment.
import { readFileSync } from "node:fs";
import { Address, scValToNative, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

const json = name => JSON.parse(readFileSync(new URL(`../../../deployments/${name}.json`, import.meta.url), "utf8"));
const { networkPassphrase } = json("testnet");
export const deployed = json("desk-testnet");
export const unit = 10n ** 14n, token = 10n ** 7n;
export const prices = { market: 108297600000000n, value: 108437500000000n };
export const collateral = 120_000n * token, waitSecs = 7_200, marketAgeSecs = 1_800, valueAgeSecs = 345_600;

const symbol = s => xdr.ScVal.scvSymbol(s), u32 = xdr.ScVal.scvU32, u64 = n => xdr.ScVal.scvU64(BigInt(n)), vec = xdr.ScVal.scvVec;
const i128 = v => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: v >> 64n, lo: BigInt.asUintN(64, v) }));
const map = fields => xdr.ScVal.scvMap(Object.keys(fields).sort().map(key => new xdr.ScMapEntry({ key: symbol(key), val: fields[key] })));
const option = (v, encode) => v === null ? xdr.ScVal.scvVoid() : encode(v);
const priced = ({ price, timestamp }) => map({ price: i128(price), timestamp: u64(timestamp) });

const limit = (amount, price) => amount * price / unit * 81n / 100n * 10_000_000n / 10_000_100n;
const flag = { stale: 8, deviation: 32, fallback: 16384 };
// The guard and, on a halt, collateral_price: what the comparing pool gets.
function compare(market, value) {
  const off = Number(market) / Number(value) - 1, far = Math.abs(off) > 0.005, halt = Math.abs(off) > 0.03;
  const reasons = (far ? flag.deviation : 0) | (halt ? flag.fallback : 0), [low, high] = [value * 995n / 1000n, value * 1005n / 1000n];
  return { state: halt ? "Halt" : far ? "Caution" : "Normal", reasons, price: !halt ? market < low ? low : market > high ? high : market : off > 0 ? value : null };
}
// The outcome of one attack with integers as text, as a run record holds it.
/** @returns {any} */
export function outcome(price, { market = prices.market, value = prices.value, ts = 1797944000, free = 1_900_000n * token } = {}) {
  // A market below the value counts as a real fall: the loan is the one that the old value allows.
  const fall = price < value, real = fall ? price : market, both = compare(price, value), [least, honest] = [real < value ? real : value, limit(collateral, market > value ? market : value)];
  const wanted = limit(collateral, fall ? value : price), most = wanted < free ? wanted : free, asked = fall || most > honest ? most : honest + 1n;
  const loan = (served, amount) => served === null ? { paid: "0", refusal: 0 } : amount <= limit(collateral, served) ? { paid: String(amount), refusal: null } : { paid: "0", refusal: 1205 };
  const pool = served => ({ price: served === null ? null : String(served), ...loan(served, asked) }), small = limit(collateral, least);
  return {
    target: ["Market"], attack_price: String(price), market: { price: String(market), timestamp: String(ts - 180) }, value: { price: String(value), timestamp: String(ts - 2460) },
    collateral: String(collateral), honest_limit: String(honest), market_worth: String(collateral * real / unit), asked: String(asked),
    market_pool: pool(price), value_pool: pool(value), both_pool: pool(both.price),
    market_guard: { state: ["Normal"], reasons: 0 }, both_guard: { state: [both.state], reasons: both.reasons },
    honest_loan: { asked: String(small), ...loan(both.price, small) }, timestamp: String(ts),
  };
}
function encoded(o) {
  const answer = ({ paid, refusal }) => ({ paid: i128(BigInt(paid)), refusal: option(refusal, u32) });
  const pool = a => map({ price: option(a.price, p => i128(BigInt(p))), ...answer(a) }), guard = g => map({ state: vec([symbol(g.state[0])]), reasons: u32(g.reasons) });
  const price = p => priced({ price: BigInt(p.price), timestamp: p.timestamp });
  return map({
    target: vec([symbol(o.target[0])]), market: price(o.market), value: price(o.value), timestamp: u64(o.timestamp),
    ...Object.fromEntries(["attack_price", "collateral", "honest_limit", "market_worth", "asked"].map(k => [k, i128(BigInt(o[k]))])),
    ...Object.fromEntries(["market_pool", "value_pool", "both_pool"].map(k => [k, pool(o[k])])),
    market_guard: guard(o.market_guard), both_guard: guard(o.both_guard), honest_loan: map({ asked: i128(BigInt(o.honest_loan.asked)), ...answer(o.honest_loan) }),
  });
}
const cash = { market: 2_000_000n * token, value: 2_000_000n * token, both: 2_000_000n * token };
// Not real transactions, and only in tests: the shape of the record that scripts/src/desk writes. One run has one price.
const run = (price, hash) => ({
  scenario: "desk", status: "complete", desk: deployed.desk, startedAt: "2026-12-23T00:00:00.000Z", transactions: [{ step: "supply dUSTRY and borrow dUSD", hash: "0a".repeat(32) }, { step: "repay and take the dUSTRY back", hash: "0b".repeat(32) }], challenges: [], contracts: {},
  attacks: [{ target: "Market", hash, outcome: outcome(price), before: { pools: Object.entries(cash).map(([pool, dUSD]) => ({ pool, dUSD: String(dUSD) })) } }],
});
export const record = run(10n * unit, "0d".repeat(32)), fallRecord = run(unit / 2n, "0f".repeat(32));

const read = text => TransactionBuilder.fromXDR(text, networkPassphrase);
const v0 = () => xdr.ExtensionPoint.v0();
const meta = returnValue => xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({
  ext: v0(), txChangesBefore: [], operations: [], txChangesAfter: [], events: [], diagnosticEvents: [],
  sorobanMeta: new xdr.SorobanTransactionMetaV2({ ext: xdr.SorobanTransactionMetaExt.v0(), returnValue }),
}));
const failed = "AAAAAAAAAGT/////AAAAAQAAAAAAAAAB////+wAAAAA=", fine = "AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA=";

// `mode` is how testnet treats a transaction: "answers", "ledger-waits" (no answer yet), "late" (no answer after its time limit),
// "faucet-waits" or "faucet-limit". `fails` names a call that fails on chain, `lateAt` one that has not reached a ledger, `lostAt` one that has, although nobody hears of it.
// `cutAfter` is a method and a number of sent transactions: after that answer testnet is `down`. `market` and `value` are our copies of the prices.
// `remembers`: a fall of a moment ago still leaves the comparing pool without a price. `unrestored`: the desk refuses every attack with its error 6.
/** @returns {any} */
export function deskChain(now, { mode = "answers", fails, market = { price: prices.market, timestamp: now - 180 }, value = { price: prices.value, timestamp: now - 2460 }, remembers = false, unrestored = false } = {}) {
  /** @type {any} */
  const fake = { mode, fails, market, now, sent: [], friendbot: 0, account: { dUSTRY: 0n, dUSD: 0n, supplied: 0n, owed: 0n, seq: 6378512n << 32n } };
  const { account } = fake;
  const guard = () => now - value.timestamp > valueAgeSecs ? { state: "Halt", reasons: flag.stale | flag.fallback, price: null } : now - fake.market.timestamp > marketAgeSecs ? { state: "Halt", reasons: 2 | flag.fallback, price: null } : compare(fake.market.price, value.price);
  const reserve = (index, supplied, lent) => map({
    config: map({ index: u32(index), decimals: u32(7), c_factor: u32(index ? 0 : 9_000_000), l_factor: u32(9_000_000), util: u32(8_000_000), max_util: u32(9_500_000),
      r_base: u32(50_000), r_one: u32(500_000), r_two: u32(1_000_000), r_three: u32(10_000_000) }),
    data: map({ b_rate: i128(10n ** 12n), d_rate: i128(10n ** 12n), b_supply: i128(supplied), d_supply: i128(lent), ir_mod: i128(token) }),
  });
  const booked = (index, amount) => xdr.ScVal.scvMap(amount ? [new xdr.ScMapEntry({ key: u32(index), val: i128(amount) })] : []);
  const requests = args => scValToNative(args[3]).map(r => [r.request_type, r.amount]);
  function call(id, name, args) {
    const own = args[0]?.type === "scvAddress" ? scValToNative(args[0]) : "";
    switch (name) {
      case "lastprice": {
        if (id === deployed.mirrors.market) return priced(fake.market);
        if (id === deployed.mirrors.value) return priced(value);
        const price = remembers ? null : guard().price;
        return option(price, p => priced({ price: p, timestamp: now }));
      }
      case "status": return map({ state: vec([symbol(guard().state)]), reasons: u32(guard().reasons) });
      case "get_reserve": return own === deployed.tokens.dUSTRY ? reserve(0, collateral, 0n) : reserve(1, 2_000_000n * token, 0n);
      case "get_positions": return own === deployed.desk ? map({ collateral: booked(0, collateral), liabilities: booked(1, 0n), supply: booked(0, 0n) })
        : map({ collateral: booked(0, account.supplied), liabilities: booked(1, account.owed), supply: booked(0, 0n) });
      case "balance": {
        const pool = Object.keys(deployed.pools).find(key => deployed.pools[key] === own);
        return i128(pool ? cash[pool] : id === deployed.tokens.dUSTRY ? account.dUSTRY : account.dUSD);
      }
      case "attack": return unrestored ? "HostError: Error(Contract, #6)\n\nEvent log (newest first):" : encoded(outcome(scValToNative(args[1]), { market: fake.market.price, ts: now }));
      case "submit":
        if (requests(args)[0][0] === 2 && guard().price === null) return "HostError: Error(WasmVm, InvalidAction)\n\nEvent log (newest first):";
        return map({});
      default: return xdr.ScVal.scvVoid();
    }
  }
  const invoked = tx => {
    const { type, func } = tx.operations[0];
    if (type !== "invokeHostFunction") return { name: type, args: [] };
    const { contractAddress, functionName, args } = func.value;
    return { id: Address.fromScAddress(contractAddress).toString(), name: String(functionName), args };
  };
  // What a transaction leaves behind.
  function apply({ name, args }) {
    if (name === "claim") { account.dUSTRY += 100n * token; account.dUSD += token; }
    if (name !== "submit") return;
    for (const [type, amount] of requests(args)) {
      if (type === 2) { account.supplied += amount; account.dUSTRY -= amount; }
      if (type === 4) { account.owed += amount + 1n; account.dUSD += amount; }
      if (type === 5) { account.dUSD -= account.owed; account.owed = 0n; }
      if (type === 3) { account.dUSTRY += account.supplied; account.supplied = 0n; }
    }
  }
  const cut = method => { if (fake.cutAfter?.[0] === method && fake.cutAfter[1] === fake.sent.length) fake.down = true; };
  // Whether a request is about the desk. The rest of the page asks the same node.
  const ours = new Set([deployed.desk, deployed.guards.both, deployed.bothOracle, ...Object.values(deployed.tokens), ...Object.values(deployed.mirrors), ...Object.values(deployed.pools)]);
  fake.owns = (method, params) => {
    if (method === "simulateTransaction") return ours.has(invoked(read(params.transaction)).id);
    if (method !== "getLedgerEntries") return ["sendTransaction", "getTransaction"].includes(method);
    const { type, value } = xdr.LedgerKey.fromXdr(params.keys[0], "base64");
    return type === "account" || ours.has(Address.fromScAddress(value.contract).toString());
  };
  fake.answer = (method, params) => {
    const latest = { latestLedger: 6378512, latestLedgerCloseTime: String(now) };
    switch (method) {
      case "getLedgerEntries": return { ...latest, entries: params.keys.map(key => {
        const { type, value: found } = xdr.LedgerKey.fromXdr(key, "base64");
        if (type === "account") {
          const entry = new xdr.AccountEntry({ accountId: found.accountId, balance: 100_000_000_000n, seqNum: account.seq, numSubEntries: 0,
            inflationDest: null, flags: 0, homeDomain: "", thresholds: new Uint8Array([1, 0, 0, 0]), signers: [], ext: xdr.AccountEntryExt.v0() });
          return { key, xdr: xdr.LedgerEntryData.account(entry).toXdr("base64"), lastModifiedLedgerSeq: latest.latestLedger };
        }
        const config = found.key.type === "scvLedgerKeyContractInstance" ? xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
          storage: [new xdr.ScMapEntry({ key: vec([symbol("Config")]), val: map({ wait_secs: u64(waitSecs), window_secs: u64(3000), max_gap_secs: u64(900), max_drop_bps: u32(1000) }) })],
        })) : map({ sources: vec([map({ max_age_secs: u64(marketAgeSecs) }), map({ max_age_secs: u64(marketAgeSecs) })]), nav: map({ max_age_secs: u64(valueAgeSecs) }), thresholds: map({ nav_dev_caution_bps: u32(50), nav_dev_halt_bps: u32(300) }) });
        const entry = new xdr.ContractDataEntry({ ext: v0(), contract: found.contract, key: found.key, durability: found.durability, val: config });
        return { key, xdr: xdr.LedgerEntryData.contractData(entry).toXdr("base64"), lastModifiedLedgerSeq: latest.latestLedger };
      }) };
      case "simulateTransaction": {
        const { id, name, args } = invoked(read(params.transaction)), answer = call(id, name, args);
        if (typeof answer === "string") return { ...latest, error: answer, events: [] };
        return { ...latest, minResourceFee: "1", events: [], transactionData: new SorobanDataBuilder().setResources(1000, 0, 100).build().toXdr("base64"),
          results: [{ auth: [], xdr: answer.toXdr("base64") }] };
      }
      case "sendTransaction": {
        const tx = read(params.transaction), found = invoked(tx), hash = Buffer.from(tx.hash()).toString("hex"), fails = found.name === fake.fails, applied = !fails && found.name !== fake.lateAt;
        fake.sent.push({ xdr: params.transaction, hash, tx, ...found, fails, applied, answer: fails || !found.id ? xdr.ScVal.scvVoid() : call(found.id, found.name, found.args) });
        account.seq = BigInt(tx.sequence);
        if (applied) apply(found);
        cut(method);
        return { status: "PENDING", hash, ...latest };
      }
      case "getTransaction": {
        const sent = fake.sent.find(t => t.hash === params.hash);
        const range = { ...latest, oldestLedger: 6254647, oldestLedgerCloseTime: String(now - 600_000), txHash: params.hash };
        // The page reads the ledger time from the answer about a transaction that cannot exist.
        if (!sent || fake.mode === "ledger-waits") return { ...range, status: "NOT_FOUND" };
        if (fake.mode === "late" || [fake.lateAt, fake.lostAt].includes(sent.name)) return { ...range, status: "NOT_FOUND", latestLedgerCloseTime: String(now + 3600) };
        if (!sent.fails && !sent.applied) { sent.applied = true; apply(sent); }
        cut(method);
        return { ...range, status: sent.fails ? "FAILED" : "SUCCESS", ledger: 6378513, createdAt: String(now), applicationOrder: 1, feeBump: false,
          envelopeXdr: sent.xdr, resultXdr: sent.fails ? failed : fine, resultMetaXdr: meta(sent.answer).toXdr("base64") };
      }
      default: return undefined;
    }
  };
  return fake;
}
