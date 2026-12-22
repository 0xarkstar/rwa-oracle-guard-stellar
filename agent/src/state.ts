import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { SubmitError, type GuardRound, type Receipt } from "./client.js";
import { canonical } from "./evidence.js";
import type { Asset, Claim, Kind } from "./wire.js";

type Context = {
  role: "reporter" | "keeper" | "watcher" | "operator"; action: string;
  asset?: Asset | null; kind?: Kind; evidence_hash?: string; id?: string;
  bond?: bigint; reward?: bigint; tx?: string | null; amount?: bigint; bucket?: number;
  round?: GuardRound | null; reasonNames?: string[]; mid?: string; quotes?: { bid: string; ask: string }; ledgerTs?: number;
  nav?: { price: string; timestamp: string; low?: string; high?: string }; depth?: string; observed?: string;
};
type Event = Omit<Context, "bond" | "reward" | "round"> & {
  round?: Omit<GuardRound, "timestamp" | "price"> & { timestamp: string; price: string } | null;
  ts: string; result: string; bond: string | null; reward: string | null;
};
type Pending = Claim & { salt: string; digest: string; tx: string };

export class Journal {
  readonly events: Event[];
  readonly pending = new Map<string, Pending>();
  private readonly file: URL;

  constructor(readonly root: URL) {
    this.file = new URL("state/events.jsonl", root);
    const directory = new URL("state/claims/", root);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(new URL("evidence/", root), { recursive: true });
    this.events = existsSync(this.file)
      ? readFileSync(this.file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    for (const name of readdirSync(directory)) {
      const p: Pending = JSON.parse(readFileSync(new URL(name, directory), "utf8"));
      this.pending.set(p.digest, p);
    }
  }

  reserve(p: Pending) {
    // Save before submission so an interrupted poll cannot lose the reveal.
    writeFileSync(new URL(`state/claims/${p.hash}.json`, this.root), canonical(p), { flag: "wx", mode: 0o600 });
    this.pending.set(p.digest, p);
    return () => this.release(p);
  }

  secondsSinceReserved(p: Pending) {
    return (Date.now() - statSync(new URL(`state/claims/${p.hash}.json`, this.root)).mtimeMs) / 1000;
  }

  private release(p: Pending) {
    unlinkSync(new URL(`state/claims/${p.hash}.json`, this.root));
    this.pending.delete(p.digest);
  }

  log(context: Context, result = "ok") {
    const line = canonical({ ts: new Date().toISOString(), asset: null, tx: null,
      kind: null, evidence_hash: null, bond: null, reward: null, ...context, result });
    appendFileSync(this.file, line + "\n");
    this.events.push(JSON.parse(line));
  }

  async send<T>(context: Context, action: () => Promise<Receipt<T>>) {
    try {
      const receipt = await action();
      if (context.action === "commit") context.id = String(receipt.value);
      if (context.action === "post_snapshot" || context.action === "settle") context.ledgerTs = receipt.ts;
      if (context.action === "refresh") context.bucket = Math.floor(receipt.ts / 300);
      this.log({ ...context, tx: receipt.hash });
      return receipt.value;
    } catch (err) {
      if (err instanceof SubmitError) {
        this.log({ ...context, tx: err.hash }, err.result);
        if (context.action === "commit" && err.result !== "unconfirmed") {
          const p = [...this.pending.values()].find(p => p.tx === err.hash);
          if (p) this.release(p);
        }
      } else this.log(context, "error");
      throw err;
    }
  }
}

export function summary(events: Event[]) {
  const filed = new Set<string>();
  const closed = new Set<string>();
  let won = 0, refunded = 0, slashed = 0, net = 0n;
  for (const e of events) {
    if (!e.id) continue;
    if (e.action === "commit" && e.result === "ok") filed.add(e.id);
    if (e.action !== "outcome" || closed.has(e.id)) continue;
    closed.add(e.id);
    if (e.result === "Accepted") {
      won++;
      net += BigInt(e.reward!);
    } else if (e.result === "Refunded") refunded++;
    else if (e.result === "Rejected" || e.result === "Expired") {
      slashed++;
      net -= BigInt(e.bond!);
    }
  }
  const abs = net < 0n ? -net : net;
  const net_tUSDC = (net < 0n ? "-" : "") + abs / 10_000_000n + "." + String(abs % 10_000_000n).padStart(7, "0");
  return { filed: filed.size, won, refunded, slashed, net_tUSDC };
}
