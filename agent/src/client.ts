import { setTimeout as wait } from "node:timers/promises";
import {
  Contract, Keypair, Networks, TransactionBuilder, nativeToScVal as sc,
  rpc, scValToNative as native, xdr, type Transaction,
} from "@stellar/stellar-sdk";
import { padResources, resourceLimit } from "../../shared/soroban.js";
import type { Deployment, keys } from "./config.js";
import type { Price, Report, Snapshot } from "./detect.js";
import {
  address, asset, checkTransfer, claim, i128, price, snapshot, symbol, u64, variant,
  type Asset, type Claim, type Kind,
} from "./wire.js";

export type Challenge = {
  asset: Asset; challenger: string; commitment: Uint8Array; ledger: number;
  committed_at: bigint; revealed_at: bigint; bond: bigint; disputer: string | null; caution: boolean;
  phase: ["Committed" | "Open" | "Disputed" | "Accepted" | "Rejected" | "Expired" | "Refunded"];
  claim: ["Hidden"] | ["Revealed", ["LiveStateMismatch"] | ["Evidence", { kind: Kind; evidence_hash: Uint8Array }]];
};
export type Windows = {
  reveal_min_ledgers: number; reveal_max_secs: bigint; dispute_window_secs: bigint;
  max_caution_secs: bigint; resolve_timeout_secs: bigint;
};
export type AssetConfig = {
  sources: { source: [string, { contract: string; asset: Asset }] }[];
  nav: {
    expected_daily_accrual_bps: number; jump_tolerance_bps: number; nav_agree_bps: number;
    max_age_secs: bigint; publishers: string[];
  } | null;
  thresholds: { min_trades_24h: number; min_volume_24h_usd: bigint; nav_dev_halt_bps: number };
};
export type AcceptedNav = Price & { low: bigint; high: bigint };
export type GuardRound = Pick<Report, "state" | "reasons" | "price" | "timestamp">;
type Reason = ["Guard", number] | ["MissingPrice" | "MissingStatus" | "WrongBucket"];
type Status = ["Open"] | ["Deferred", Reason] | ["Settled", ["Yes" | "No"], bigint] | ["Void"];
export type Prediction = {
  spec: {
    oracle: string; oracle_kind: ["Guard" | "Sep40Only"]; asset: Asset;
    condition: ["PriceAbove" | "PriceBelow", bigint]; collateral: string;
    close_ts: bigint; expiry_ts: bigint; settle_window_secs: bigint; max_defer_secs: bigint;
    question: string;
  };
  resolution: bigint;
  pools: { yes: bigint; no: bigint };
  status: Status;
};
export type Receipt<T = unknown> = { hash: string; value: T; ts: number };
type BeforeSend = (hash: string) => void | (() => void);
export class SubmitError extends Error {
  readonly exceeded: boolean;
  constructor(readonly hash: string, readonly result: "failed" | "rejected" | "unconfirmed", xdrResult?: xdr.TransactionResult) {
    super(result);
    const code = xdrResult?.result;
    this.exceeded = code?.type === "txFailed" &&
      code.value.some(op => op.type === "opInner" && op.value.value.type === resourceLimit);
  }
}

export async function submit(server: Pick<rpc.Server, "sendTransaction" | "getTransaction">,
  tx: Transaction, pause = () => wait(1500)) {
  const hash = Buffer.from(tx.hash()).toString("hex");
  for (let i = 0; i < 80; i++) {
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR") throw new SubmitError(hash, "rejected", sent.errorResult);
    if (sent.status !== "TRY_AGAIN_LATER") break;
    if (i === 79) throw new SubmitError(hash, "rejected");
    await pause();
  }
  for (let i = 0; i < 90; i++) {
    const result = await server.getTransaction(hash);
    if (result.status === "SUCCESS") return result;
    if (result.status === "FAILED") throw new SubmitError(hash, "failed", result.resultXdr);
    await pause();
  }
  throw new SubmitError(hash, "unconfirmed");
}

export class Client {
  readonly who: string;
  constructor(readonly server: rpc.Server, readonly ids: Deployment, private signers: ReturnType<typeof keys>) {
    this.who = signers.agent.publicKey();
  }

  private async simulate(source: Keypair, id: string, method: string, args: xdr.ScVal[]) {
    const account = await this.server.getAccount(source.publicKey());
    const tx = new TransactionBuilder(account, { fee: "200000", networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(id).call(method, ...args)).setTimeout(180).build();
    const sim = await this.server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error("Simulation failed for " + method);
    return { tx, sim, result: sim.result };
  }

  private async read<T>(id: string, method: string, ...args: xdr.ScVal[]): Promise<T> {
    const { result } = await this.simulate(this.signers.agent, id, method, args);
    return native(result.retval);
  }

  private async write<T = void>(id: string, method: string, args: xdr.ScVal[], signer = this.signers.agent,
    bond?: bigint, beforeSend?: BeforeSend, retry = false): Promise<Receipt<T>> {
    const { tx, sim, result } = await this.simulate(signer, id, method, args);
    if (bond !== undefined) checkTransfer(result.auth, bond);
    padResources(sim.transactionData, retry);
    const prepared = rpc.assembleTransaction(tx, sim).build();
    prepared.sign(signer);
    const hash = Buffer.from(prepared.hash()).toString("hex");
    const release = beforeSend?.(hash);
    let sent;
    try {
      sent = await submit(this.server, prepared);
    } catch (error) {
      if (!(error instanceof SubmitError)) throw new SubmitError(hash, "unconfirmed");
      if (!error.exceeded || retry) throw error;
      release?.();
      return this.write<T>(id, method, args, signer, bond, beforeSend, true);
    }
    return { hash, value: sent.returnValue && native(sent.returnValue), ts: sent.createdAt };
  }

  setup_finalized() { return this.read<boolean>(this.ids.guard, "setup_finalized"); }
  assets() { return this.read<Asset[]>(this.ids.guard, "assets"); }
  status(a: Asset) { return this.read<Report>(this.ids.guard, "status", asset(a)); }
  round_at(a: Asset, ts: bigint) {
    return this.read<GuardRound | null>(this.ids.guard, "round_at", asset(a), u64(ts));
  }
  evaluate(a: Asset) { return this.read<Report>(this.ids.guard, "evaluate", asset(a)); }
  lastprice(a: Asset) { return this.read<Price | null>(this.ids.guard, "lastprice", asset(a)); }
  refresh(a: Asset) { return this.write<Report>(this.ids.guard, "refresh", [asset(a)]); }
  post_snapshot(a: Asset, s: Snapshot) {
    const { attester } = this.signers;
    return this.write(this.ids.guard, "post_snapshot", [asset(a), address(attester.publicKey()), snapshot(s)], attester);
  }
  publish_nav(a: Asset, p: Price, publisher: Keypair) {
    return this.write(this.ids.guard, "publish_nav",
      [asset(a), address(publisher.publicKey()), i128(p.price), u64(p.timestamp)], publisher);
  }
  feed_price(feed: string, a: Asset) { return this.read<Price | null>(feed, "lastprice", asset(a)); }
  sync(desk: string) { return this.write(desk, "sync", []); }
  observe(contract: string, a: Asset) { return this.write(contract, "observe", [asset(a)]); }
  set_mirror(feed: string, p: Price) { return this.write(feed, "set", [price(p)], this.signers.marketMaker); }
  set_sep(feed: string, a: Asset, p: Price) {
    return this.write(feed, "set_sep", [asset(a), price(p), sc(14, { type: "u32" })], this.signers.marketMaker);
  }

  required_bond(a: Asset) { return this.read<bigint>(this.ids.challenge, "required_bond", asset(a)); }
  commitment_of(a: Asset, c: Claim, salt: Uint8Array) {
    return this.read<Uint8Array>(this.ids.challenge, "commitment_of", asset(a), claim(c), sc(salt), address(this.who));
  }
  commit(a: Asset, digest: Uint8Array, bond: bigint, beforeSend: BeforeSend) {
    return this.write<bigint>(this.ids.challenge, "commit", [address(this.who), asset(a), sc(digest)],
      this.signers.agent, bond, beforeSend);
  }
  reveal(id: bigint, c: Claim, salt: Uint8Array) {
    return this.write(this.ids.challenge, "reveal", [u64(id), claim(c), sc(salt)]);
  }
  finalize(id: bigint) { return this.write(this.ids.challenge, "finalize", [u64(id)]); }
  expire(id: bigint) { return this.write(this.ids.challenge, "expire", [u64(id)]); }
  expire_caution(id: bigint) { return this.write(this.ids.challenge, "expire_caution", [u64(id)]); }
  resolve_timeout(id: bigint) { return this.write(this.ids.challenge, "resolve_timeout", [u64(id)]); }
  claimable() { return this.read<bigint>(this.ids.challenge, "claimable", address(this.who)); }
  withdraw() { return this.write(this.ids.challenge, "withdraw", [address(this.who)]); }
  get(id: bigint) { return this.read<Challenge>(this.ids.challenge, "get", u64(id)); }
  open_count(a: Asset) { return this.read<number>(this.ids.challenge, "open_count", asset(a)); }

  market(id: bigint) { return this.read<Prediction>(this.ids.predictionMarket, "market", u64(id)); }
  settle(id: bigint) { return this.write<Status>(this.ids.predictionMarket, "settle", [u64(id)]); }

  async inputs(a: Asset) {
    const key = (name: string, ...args: xdr.ScVal[]) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: new Contract(this.ids.guard).address().toScAddress(),
      key: variant(name, asset(a), ...args), durability: xdr.ContractDataDurability.persistent,
    }));
    const names = ["Config", "Nav", "PendingNav", "Count", "Snapshot"];
    const { entries } = await this.server.getLedgerEntries(...names.map(name => key(name)));
    const fields = new Map();
    let pendingLedger: number | undefined;
    for (const { val, lastModifiedLedgerSeq } of entries) {
      if (val.type !== "contractData") continue;
      const [name] = native(val.contractData.key);
      fields.set(name, native(val.contractData.val));
      if (name === "PendingNav") pendingLedger = lastModifiedLedgerSeq;
    }
    const snapshots = fields.get("Snapshot") as Record<string, Snapshot> | undefined;
    const pending = fields.get("PendingNav") as Price | undefined;
    const count = fields.get("Count") as bigint | undefined;
    const day = 86_400n;
    const size = day + 2n;
    const points = new Map<bigint, Price>();
    const fetchPoints = async (...indices: bigint[]) => {
      const result = await this.server.getLedgerEntries(...indices.map(i => key("Checkpoint", u64(i % size))));
      for (const { val } of result.entries) {
        if (val.type === "contractData") points.set(native(val.contractData.key)[2], native(val.contractData.val));
      }
    };
    if (count && count > 1n) await fetchPoints(count - 2n, count - 1n);
    const previous = count && count > 1n ? points.get((count - 2n) % size) : undefined;
    const latest = count ? points.get((count - 1n) % size) : undefined;

    // The two checkpoints that within_bound compares with a NAV accepted at timestamp.
    const navBounds = async (timestamp: bigint) => {
      if (!count) throw new Error("Missing NAV checkpoint");
      const read = async (i: bigint) => {
        if (!points.has(i % size)) await fetchPoints(i);
        const point = points.get(i % size);
        if (!point) throw new Error("Missing NAV checkpoint");
        return point;
      };
      // Match the guard's binary search over logical indices, including a wrapped ring.
      const cutoff = timestamp > day ? timestamp - day : 0n;
      let lo = count > size ? count - size : 0n;
      let hi = count;
      while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if ((await read(mid)).timestamp <= cutoff) lo = mid;
        else hi = mid;
      }
      return { anchor: await read(lo), latest: await read(count - 1n) };
    };
    // PendingNav stores the oldest vote. within_bound ran at the write ledger's close.
    const pendingBounds = async () => {
      if (!pending || !count || pendingLedger === undefined) throw new Error("Missing pending NAV reference");
      const { ledgers: [ledger] } = await this.server.getLedgers({ startLedger: pendingLedger, pagination: { limit: 1 } });
      if (ledger?.sequence !== pendingLedger) throw new Error("Missing pending NAV ledger");
      const timestamp = BigInt(ledger.ledgerCloseTime);
      return { ...await navBounds(timestamp), current: { price: pending.price, timestamp } };
    };
    return {
      config: fields.get("Config") as AssetConfig,
      nav: fields.get("Nav") as AcceptedNav | undefined,
      pending, pendingBounds, navBounds, previous, latest, snapshots,
      posted: snapshots?.[this.signers.attester.publicKey()],
    };
  }

  async challenges() {
    const { entries: [entry] } = await this.server.getLedgerEntries(new Contract(this.ids.challenge).getFootprint());
    const v = entry?.val.type === "contractData" && entry.val.contractData.val;
    if (!v || v.type !== "scvContractInstance") throw new Error("Missing challenge instance");
    const fields = new Map(v.instance.storage?.map(e => [native(e.key)[0], native(e.val)]));
    const windows: Windows = fields.get("Config");
    if (!windows) throw new Error("Initialize the challenge contract");
    return { windows, last: BigInt(fields.get("LastId") ?? 0) };
  }

  async accepted(id: bigint, startLedger: number) {
    const { events } = await this.server.getEvents({
      startLedger, filters: [{ type: "contract", contractIds: [this.ids.challenge],
        topics: [[symbol("finalize").toXdr("base64"), u64(id).toXdr("base64")]] }],
    });
    if (!events.length) throw new Error("Missing finalize event");
    return { reward: native(events[0].value).reward as bigint, tx: events[0].txHash };
  }
}
