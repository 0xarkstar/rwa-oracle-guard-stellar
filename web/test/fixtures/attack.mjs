// Testnet's side of "Try the attack". attacks.json holds four calls sent from the page on 2026-12-22:
// what the contract returned, with the hash and ledger of each.
import { readFileSync } from "node:fs";
import { SorobanDataBuilder, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const deployment = json("../../../deployments/testnet.json");
const { attacks } = json("attacks.json");
const scale = 100_000_000_000_000n;
const decode = text => xdr.ScVal.fromXdr(text, "base64");
const priceOf = value => scValToNative(value).attack_price;
const recorded = new Map(Object.values(attacks).map(({ returnValue }) => [priceOf(decode(returnValue)), decode(returnValue)]));

const i128 = v => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: v >> 64n, lo: BigInt.asUintN(64, v) }));
const put = (map, changes) => xdr.ScVal.scvMap(map.value.map(e =>
  new xdr.ScMapEntry({ key: e.key, val: changes[scValToNative(e.key)]?.(e.val) ?? e.val })));
// A far price without a recording gets the recorded answer for 10 with its own numbers.
const answered = price => recorded.get(price) ?? put(recorded.get(10n * scale), {
  attack_price: () => i128(price),
  ...Object.fromEntries(["single_feed", "guard_without_nav"].map(name =>
    [name, was => put(was, { price: () => i128(price), would_lend: () => i128(price * 9n / 10n) })])),
});

const read = text => TransactionBuilder.fromXDR(text, deployment.networkPassphrase);
export const isAttack = text => String(read(text).operations[0].func.value.functionName) === "attack";
const v0 = () => xdr.ExtensionPoint.v0();
const meta = returnValue => xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({
  ext: v0(), txChangesBefore: [], operations: [], txChangesAfter: [], events: [], diagnosticEvents: [],
  sorobanMeta: new xdr.SorobanTransactionMetaV2({ ext: xdr.SorobanTransactionMetaExt.v0(), returnValue }),
}));

// `mode` is how testnet behaves: "answers", "faucet-waits", "faucet-limit", "ledger-waits", "late" or "never".
// `sent` collects every transaction that reached it.
export function testnet(now, mode = "answers") {
  const fake = { mode, sent: [], friendbot: 0 };
  const seqNum = String(6378512n << 32n);
  fake.answer = (method, params) => {
    const latest = { latestLedger: 6378512, latestLedgerCloseTime: String(now) };
    switch (method) {
      case "getLedgerEntries": {
        const [key] = params.keys, { value } = xdr.LedgerKey.fromXdr(key, "base64");
        const account = new xdr.AccountEntry({ accountId: value.accountId, balance: 100_000_000_000n, seqNum: BigInt(seqNum), numSubEntries: 0,
          inflationDest: null, flags: 0, homeDomain: "", thresholds: new Uint8Array([1, 0, 0, 0]), signers: [], ext: xdr.AccountEntryExt.v0() });
        return { ...latest, entries: [{ key, xdr: xdr.LedgerEntryData.account(account).toXdr("base64"), lastModifiedLedgerSeq: latest.latestLedger }] };
      }
      case "simulateTransaction": {
        const [price] = read(params.transaction).operations[0].func.value.args;
        return { ...latest, minResourceFee: "1", events: [], transactionData: new SorobanDataBuilder().setResources(1000, 0, 100).build().toXdr("base64"),
          results: [{ auth: [], xdr: answered(scValToNative(price)).toXdr("base64") }] };
      }
      case "sendTransaction": {
        const tx = read(params.transaction);
        fake.sent.push({ xdr: params.transaction, hash: Buffer.from(tx.hash()).toString("hex"), price: scValToNative(tx.operations[0].func.value.args[0]) });
        return { status: "PENDING", hash: fake.sent.at(-1).hash, ...latest };
      }
      case "getTransaction": {
        const sent = fake.sent.find(t => t.hash === params.hash);
        const range = { ...latest, oldestLedger: 6254647, oldestLedgerCloseTime: String(now - 600_000), txHash: params.hash };
        // The page reads the ledger time from the answer about a transaction that cannot exist.
        if (!sent && /^0+$/.test(params.hash)) return { ...range, status: "NOT_FOUND" };
        if (fake.mode === "ledger-waits") return { ...range, status: "NOT_FOUND" };
        // After the time limit of the transaction.
        if (fake.mode !== "answers") return { ...range, status: "NOT_FOUND", latestLedgerCloseTime: String(now + 3600) };
        return { ...range, status: "SUCCESS", ledger: 6378513, createdAt: String(now), applicationOrder: 1, feeBump: false,
          envelopeXdr: sent.xdr, resultXdr: "AAAAAAAAUmQAAAAAAAAAAQAAAAAAAAAYAAAAANxhP56/lFd7f7N/GRxCBnQwOoScMER7aP9rmn3LIGKyAAAAAA==",
          resultMetaXdr: meta(answered(sent.price)).toXdr("base64") };
      }
      default: return undefined;
    }
  };
  return fake;
}
