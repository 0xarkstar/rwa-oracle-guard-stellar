import { Account, Address, Contract, nativeToScVal, rpc, scValToNative, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { ContractError, entryKey, gaveUp, Host, NeedEntry, type EntryKey, type Native } from "./host";
import { bytes, setAddressKey, text, toHex, V, type Val } from "./values";

// Ledger entries and contract code from a public server. Read-only.
setAddressKey(a => a.startsWith("C") ? "\x01" + text(StrKey.decodeContract(a)) : "\x00" + text(StrKey.decodeEd25519PublicKey(a)));

const refuse = (why: string): never => { throw new Error(why); };
export class NoAnswer extends Error {}
type Server = Pick<rpc.Server, "getLedgerEntries" | "getLatestLedger" | "simulateTransaction">;
const askMs = 20_000, tries = 3;

// The SDK gives bytes and names as they are or wrapped, depending on their type.
const raw = (x: unknown): string => x instanceof Uint8Array ? text(x)
  : raw((x as { bytes?: Uint8Array; value?: Uint8Array }).bytes ?? (x as { value?: Uint8Array }).value ?? refuse("An unknown form of bytes"));

export function fromSc(s: xdr.ScVal): Val {
  switch (s.type) {
    case "scvBool": return V.bool(s.b);
    case "scvVoid": return V.void;
    case "scvU32": return V.u32(s.u32);
    case "scvI32": return { t: "i32", v: s.i32 };
    case "scvU64": case "scvI64": case "scvU128": case "scvI128": case "scvU256": case "scvI256":
      return { t: s.type.slice(3).toLowerCase() as "u64", v: BigInt(scValToNative(s)) };
    case "scvTimepoint": return { t: "time", v: BigInt(scValToNative(s)) };
    case "scvDuration": return { t: "dur", v: BigInt(scValToNative(s)) };
    case "scvBytes": return { t: "bytes", v: raw(s.bytes) };
    case "scvString": return { t: "str", v: raw(s.str) };
    case "scvSymbol": return V.sym(raw(s.sym));
    case "scvVec": return V.vec((s.vec ?? []).map(fromSc));
    case "scvMap": return { t: "map", v: (s.map ?? []).map(e => [fromSc(e.key), fromSc(e.val)]) };
    case "scvAddress": return V.addr(Address.fromScVal(s).toString());
    default: throw new Error(`A value of type ${s.type}`);
  }
}
export const fromBase64 = (value: string) => fromSc(xdr.ScVal.fromXDR(value, "base64"));

export function toSc(v: Val): xdr.ScVal {
  switch (v.t) {
    case "true": case "false": return xdr.ScVal.scvBool(v.t === "true");
    case "void": return xdr.ScVal.scvVoid();
    case "u32": return xdr.ScVal.scvU32(v.v);
    case "i32": return xdr.ScVal.scvI32(v.v);
    case "u64": case "i64": case "u128": case "i128": case "u256": case "i256": return nativeToScVal(v.v, { type: v.t });
    case "bytes": return xdr.ScVal.scvBytes(bytes(v.v));
    case "str": return xdr.ScVal.scvString(v.v);
    case "sym": return xdr.ScVal.scvSymbol(v.v);
    case "vec": return xdr.ScVal.scvVec(v.v.map(toSc));
    case "map": return xdr.ScVal.scvMap(v.v.map(([key, val]) => new xdr.ScMapEntry({ key: toSc(key), val: toSc(val) })));
    case "addr": return new Address(v.v).toScVal();
    default: throw new Error(`A key of type ${v.t}`);
  }
}

const dataKey = (c: string, key: xdr.ScVal, temporary = false) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: new Address(c).toScAddress(), key,
  durability: temporary ? xdr.ContractDataDurability.temporary : xdr.ContractDataDurability.persistent,
}));

export type Moment = { seq: number; time: number };
export type Recorded = { state: Record<string, string | null>; codeOf: Record<string, string | null> };
export type Run = { ok: true; v: Val; h: Host } | { ok: false; e: Error; h: Host };

// What was read so far. A run that needs more fetches it and starts again.
export class World {
  readonly state = new Map<string, Val | null>();
  // The hash of a contract's code, or null for a token without code.
  readonly codeOf = new Map<string, string | null>();
  private readonly code = new Map<string, WebAssembly.Module>();
  requests = 0;
  constructor(private readonly server: Server, readonly passphrase: string) {}

  private async ask<T>(what: (server: Server) => Promise<T>): Promise<T> {
    for (let i = 1; ; i++) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      this.requests++;
      try {
        return await Promise.race([what(this.server), new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("timeout")), askMs); })]);
      } catch (error) {
        if (i === tries) throw new NoAnswer("The public server did not answer", { cause: error });
        await new Promise(go => setTimeout(go, 1200 * i));
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async now(): Promise<Moment> {
    const { sequence, closeTime } = await this.ask(s => s.getLatestLedger());
    return { seq: sequence, time: Number(closeTime) };
  }

  // Everything read so far, to run the same test again without the network.
  dump(): Recorded {
    const state = Object.fromEntries([...this.state].map(([key, v]) => [key, v && toSc(v).toXDR("base64")]));
    return { state, codeOf: Object.fromEntries(this.codeOf) };
  }
  load({ state, codeOf }: Recorded) {
    for (const [key, v] of Object.entries(state)) this.state.set(key, v === null ? null : fromBase64(v));
    for (const [c, id] of Object.entries(codeOf)) this.codeOf.set(c, id);
  }

  put(entry: EntryKey, v: Val | null) { this.state.set(entryKey(entry), v); }
  addCode(id: string, module: WebAssembly.Module) { this.code.set(id, module); }
  module(c: string) { const id = this.codeOf.get(c); return id ? this.code.get(id) : undefined; }

  async contracts(ids: string[]) {
    const missing = [...new Set(ids)].filter(c => !this.codeOf.has(c));
    if (!missing.length) return;
    const { entries } = await this.ask(s => s.getLedgerEntries(...missing.map(c => dataKey(c, xdr.ScVal.scvLedgerKeyContractInstance()))));
    const found: [string, string | null][] = [];
    for (const { val } of entries) {
      if (val.type !== "contractData" || val.contractData.val.type !== "scvContractInstance") continue;
      const c = Address.fromScAddress(val.contractData.contract).toString(), { storage, executable } = val.contractData.val.instance;
      for (const e of storage ?? []) this.put({ c, k: fromSc(e.key), t: 2 }, fromSc(e.val));
      if (executable.type === "contractExecutableWasm") found.push([c, toHex(raw(executable.wasmHash))]);
      else if (executable.type === "contractExecutableStellarAsset") found.push([c, null]);
      else refuse(`${c} gets its code in a way that this host does not know`);
    }
    await this.fetchCode(found.flatMap(([, id]) => id ?? []));
    for (const [c, id] of found) this.codeOf.set(c, id);
  }

  async fetchCode(hashes: string[]) {
    const missing = [...new Set(hashes)].filter(id => !this.code.has(id));
    if (!missing.length) return;
    const keys = missing.map(id => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Uint8Array.from(id.match(/../g)!, x => parseInt(x, 16)) })));
    for (const { val } of (await this.ask(s => s.getLedgerEntries(...keys))).entries) {
      if (val.type === "contractCode") this.code.set(toHex(raw(val.contractCode.hash)), new WebAssembly.Module(val.contractCode.code as Uint8Array<ArrayBuffer>));
    }
  }

  async entries(wanted: EntryKey[]) {
    const list = wanted.filter(e => !this.state.has(entryKey(e)));
    for (let i = 0; i < list.length; i += 150) {
      const part = list.slice(i, i + 150), keys = part.map(e => dataKey(e.c, toSc(e.k), e.t === 0));
      const { entries } = await this.ask(s => s.getLedgerEntries(...keys));
      const got = new Map(entries.map(e => [e.key.toXDR("base64"), e.val.type === "contractData" ? fromSc(e.val.contractData.val) : null]));
      part.forEach((e, j) => this.put(e, got.get(keys[j].toXDR("base64")) ?? null));
    }
  }

  // Runs `f` on a fresh host. Only a contract's own refusal is an answer; everything else is thrown.
  async run(at: Moment & { native?: Record<string, Native | undefined> }, f: (h: Host) => Val): Promise<Run> {
    for (let i = 0; i < 400; i++) {
      const h = new Host({
        ...at, state: this.state,
        code: c => {
          const id = this.codeOf.get(c);
          if (id === undefined) throw new NeedEntry({ code: c });
          if (id === null) return null;
          return this.code.get(id) ?? refuse(`The code of ${c} is not on the ledger`);
        },
      });
      try {
        return { ok: true, v: f(h), h };
      } catch (e) {
        if (e instanceof ContractError || gaveUp(e)) return { ok: false, e: e as Error, h };
        if (!(e instanceof NeedEntry)) throw e;
        if ("code" in e.entry || (e.entry.t === 2 && !this.codeOf.has(e.entry.c))) {
          const c = "code" in e.entry ? e.entry.code : e.entry.c;
          await this.contracts([c]);
          if (!this.codeOf.has(c)) refuse(`There is no contract ${c}`);
        } else if (e.entry.t === 2) this.put(e.entry, null);
        else await this.entries([e.entry]);
      }
    }
    return refuse("The run needs too many ledger entries");
  }

  // The network's own answer to the same call, to compare with.
  async simulate(c: string, fn: string, args: Val[]): Promise<Val | null> {
    const nobody = StrKey.encodeEd25519PublicKey(new Uint8Array(32));
    const tx = new TransactionBuilder(new Account(nobody, "0"), { fee: "100", networkPassphrase: this.passphrase })
      .addOperation(new Contract(c).call(fn, ...args.map(toSc))).setTimeout(0).build();
    const answer = await this.ask(s => s.simulateTransaction(tx));
    return rpc.Api.isSimulationSuccess(answer) && answer.result ? fromSc(answer.result.retval) : null;
  }
}
