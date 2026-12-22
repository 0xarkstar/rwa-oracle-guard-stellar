import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Challenge, Client, Windows } from "./client.js";
import { liveFindings, type Finding } from "./detect.js";
import { evidence } from "./evidence.js";
import { Journal } from "./state.js";
import { commitment, type Asset, type Kind } from "./wire.js";

export function due(r: Challenge, w: Windows, now: bigint) {
  const [phase] = r.phase;
  if (phase === "Committed" && now > r.committed_at + w.reveal_max_secs) return "expire";
  if (phase !== "Open" && phase !== "Disputed") return;
  const end = r.revealed_at + w.dispute_window_secs;
  if (phase === "Open" && now >= end) return "finalize";
  if (phase === "Disputed" && now >= end + w.resolve_timeout_secs) return "resolve_timeout";
  if (r.caution && now >= r.revealed_at + w.max_caution_secs) return "expire_caution";
}

function disclosed(r: Challenge) {
  const c = r.claim[1];
  if (!c) return;
  if (c[0] === "LiveStateMismatch") return { kind: c[0] };
  return { kind: c[1].kind, evidence_hash: Buffer.from(c[1].evidence_hash).toString("hex") };
}

export class Challenges {
  constructor(private client: Client, private journal: Journal, private maxBond: bigint) {}

  private async covered(a: Asset, kind: Kind, last: bigint, open: number) {
    if (!open) return false;
    for (let id = last; id > 0n; id--) {
      const r = await this.client.get(id);
      if (r.asset[0] === a[0] && r.asset[1] === a[1] &&
          ["Open", "Disputed"].includes(r.phase[0])) {
        if (disclosed(r)?.kind === kind) return true;
        if (--open === 0) return false;
      }
    }
    throw new Error("Open challenge count changed");
  }

  async file(a: Asset, finding: Finding) {
    const c = await evidence(this.journal.root, a, finding);
    const ctx = { role: "watcher" as const, asset: a, action: "finding", kind: c.kind, evidence_hash: c.hash };
    if ([...this.journal.pending.values()].some(p => p.hash === c.hash)) {
      return this.journal.log(ctx, "duplicate");
    }
    const open = await this.client.open_count(a);
    const { windows, last } = await this.client.challenges();
    if (await this.covered(a, c.kind, last, open)) return this.journal.log(ctx, "already_open");
    const bond = await this.client.required_bond(a);
    if (bond > this.maxBond) return this.journal.log({ ...ctx, bond }, "over_max");
    const probe = { kind: c.kind, hash: randomBytes(32).toString("hex") };
    const probeSalt = randomBytes(32);
    const expected = commitment(a, probe, probeSalt, this.client.who);
    if (!expected.equals(await this.client.commitment_of(a, probe, probeSalt))) {
      this.journal.log(ctx, "commitment_mismatch");
      throw new Error("Invalid commitment");
    }
    if (c.kind === "LiveStateMismatch") {
      const [stored, live] = await Promise.all([this.client.status(a), this.client.evaluate(a)]);
      if (!liveFindings(stored, live).length) return this.journal.log(ctx, "recovered");
    }
    const salt = randomBytes(32);
    const digest = commitment(a, c, salt, this.client.who);
    const id = await this.journal.send({ ...ctx, action: "commit", bond }, () =>
      this.client.commit(a, digest, bond, tx => this.journal.reserve({
        ...c, salt: salt.toString("hex"), digest: digest.toString("hex"), tx,
      })));
    await this.process(id, windows);
  }

  async keep() {
    const { windows, last } = await this.client.challenges();
    const done = new Set(this.journal.events.filter(e => e.action === "outcome").map(e => e.id));
    let failed = false;
    for (let id = last; id > 0n; id--) {
      if (done.has(String(id))) continue;
      try {
        await this.process(id, windows);
      } catch {
        this.journal.log({ role: "keeper", action: "check_challenge", id: String(id) }, "error");
        failed = true;
      }
    }
    if (failed) throw new Error("Challenge maintenance failed");
  }

  private async process(id: bigint, windows: Windows) {
    const client = this.client;
    let r = await client.get(id);
    const ours = r.challenger === client.who;
    const p = ours && this.journal.pending.get(Buffer.from(r.commitment).toString("hex"));
    const info = p ? { kind: p.kind, evidence_hash: p.hash } : disclosed(r);
    const context = { asset: r.asset, id: String(id), bond: r.bond, ...info };
    if (p && !this.journal.events.some(e => e.action === "commit" && e.result === "ok" && e.tx === p.tx)) {
      this.journal.log({ ...context, role: "watcher", action: "commit", tx: p.tx });
    }

    // Without local state there is nothing to account for, and the RPC may have dropped the event.
    if (!["Committed", "Open", "Disputed"].includes(r.phase[0]) && !p) return;
    let ledger = await client.server.getLatestLedger();
    if (p && r.phase[0] === "Committed") {
      while (ledger.sequence < r.ledger + windows.reveal_min_ledgers &&
             !due(r, windows, BigInt(ledger.closeTime))) {
        await wait(1500);
        ledger = await client.server.getLatestLedger();
      }
      if (!due(r, windows, BigInt(ledger.closeTime))) {
        await this.journal.send({ ...context, role: "watcher", action: "reveal" },
          () => client.reveal(id, p, Buffer.from(p.salt, "hex")));
        r = await client.get(id);
      }
    }
    const action = due(r, windows, BigInt(ledger.closeTime));
    if (action) {
      await this.journal.send({ ...context, role: "keeper", action }, () => client[action](id));
      r = await client.get(id);
    }
    const [phase] = r.phase;
    if (!ours || ["Committed", "Open", "Disputed"].includes(phase)) return;
    const payout = phase === "Accepted" ? await client.accepted(id, r.ledger) : undefined;
    const reward = payout ? payout.reward + (r.disputer ? r.bond / 2n : 0n) : 0n;
    this.journal.log({ ...context, role: "watcher", action: "outcome", tx: payout?.tx ?? null, reward }, phase);
  }
}
