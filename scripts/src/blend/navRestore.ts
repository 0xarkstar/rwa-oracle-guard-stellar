import { setTimeout as wait } from "node:timers/promises";
import { Contract, scValToNative as native, type Keypair, type xdr } from "@stellar/stellar-sdk";
import { guardReport, type GuardReportValue } from "../attack/plan.js";
import type { Run } from "../attack/record.js";
import { horizonSnapshot, PRICE_ONE, publishNav, type Ctx } from "../attack/replay.js";
import { address, connect, priceArg, snapshotArg, u32, type Chain } from "../attack/testnet.js";
import { loadDeployment, scale, type Deployment } from "../deploy/plan.js";
import { server, writer } from "../deploy/rpc.js";
import { loadBlendKeys, type KeyRole } from "../testnet.js";
import { ask, asksOf, replenish, type Ask } from "./market.js";
import type { WithNav } from "./navSetup.js";
import { patientReads, patientSends } from "./patient.js";

export const restoreCommand = "npm --prefix scripts run blend -- nav-restore";
// The demo maker's quotes, for a process that did not see them before the purchase.
export const knownAsks: Ask[] = [
  { amount: "4.0000000", price_r: { n: 101, d: 100 } }, { amount: "5.0000000", price_r: { n: 51, d: 50 } },
];

export type RestoreStep = { name: string; done: () => Promise<boolean>; act: () => Promise<unknown> };
export type Restored = { name: string; restored: boolean | null; error?: string };
const text = (error: unknown) => error instanceof Error ? error.message : JSON.stringify(error);

// Every step has its own attempts, so a failed one never skips the others. The ones that failed
// get another round, because a guard needs the feeds that an earlier step sets. Each attempt first
// reads the chain and sends nothing if the step is done. The answer is read again at the end.
export async function runSteps(steps: RestoreStep[], pauses = [5000, 15_000, 30_000, 30_000]): Promise<Restored[]> {
  const errors = new Map<string, string>();
  let open = steps;
  for (let round = 0; open.length && round <= pauses.length; round++) {
    if (round) await wait(pauses[round - 1]);
    const failed: RestoreStep[] = [];
    for (const step of open) {
      const { name, done, act } = step;
      try {
        if (!await done()) {
          await act();
          if (!await done()) throw new Error("The chain does not show it after the transaction");
        }
      } catch (error) {
        failed.push(step);
        errors.set(name, text(error));
        console.log(`${name}: attempt ${round + 1} failed: ${text(error)}`);
      }
    }
    open = failed;
  }
  const results: Restored[] = [];
  for (const { name, done } of steps) {
    const error = errors.get(name);
    const restored = await done().catch(() => null);
    results.push({ name, restored, ...(restored ? {} : { error: error ?? (restored === null ? "could not be read" : "changed again") }) });
  }
  return results;
}

export const notRestored = (steps: Restored[]) => steps.filter(s => !s.restored);
export function report(steps: Restored[]) {
  for (const { name, restored, error } of steps) {
    console.log(`${restored ? "restored" : restored === null ? "UNKNOWN" : "NOT RESTORED"}: ${name}${error ? ` (${error})` : ""}`);
  }
  if (notRestored(steps).length) console.log(`Repair what is left with: ${restoreCommand}`);
}

export function patient(c: Chain) {
  patientReads(server.httpClient);
  patientSends(server);
  patientReads(c.horizon.httpClient);
}

// The maker's asks, both feeds at 1.00, the NAV and a Normal round without reasons in both guards.
export async function restore(stage: "setup" | "cleanup" | "restore", { chain, record, d, attacker, guards, makerAsks }: {
  chain: Chain; record: Run; d: Deployment; attacker: Keypair; guards: Record<string, string>; makerAsks: Ask[];
}) {
  const keys = chain.keys!;
  const { issuer, marketMaker, attester } = chain.pub;
  // One pending transaction per label. A second attempt first looks for the hash of the first one.
  const pendings = new Map<string, NonNullable<Deployment["pending"]>>();
  async function send(label: string, key: Keypair, op: xdr.Operation | xdr.Operation[]): Promise<unknown> {
    chain.step(label);
    if (!pendings.has(label)) pendings.set(label, { contracts: {}, completed: [] });
    const pending = pendings.get(label)!;
    try {
      return await writer(pending, () => {
        const hash = pending.transaction?.hash;
        if (hash && !record.transactions.some(t => t.hash === hash)) record.transactions.push({ step: label, hash });
      })(key, op, label);
    } catch (error) {
      // The first transaction expired outside every ledger, and a later step used its sequence number.
      if (!text(error).startsWith("Unconfirmed transaction with consumed sequence")) throw error;
      pendings.delete(label);
      return send(label, key, op);
    }
  }
  const c: Chain = {
    ...chain,
    call: (label: string, role: KeyRole, id: string, method: string, ...args: xdr.ScVal[]) =>
      send(label, keys[role], new Contract(id).call(method, ...args)),
    async waitHorizon(closeTime) {
      for (let i = 0; await chain.horizonNow() < closeTime; i++) {
        if (i === 40) throw new Error("Horizon is behind the ledger");
        await wait(1500);
      }
    },
  };
  const ctx: Ctx = { c, record, watch: { start: 0 }, d };
  const since = await c.now().catch(() => Math.floor(Date.now() / 1000));
  const asks = async (account: string) => {
    await c.waitHorizon(await c.now());
    return asksOf((await c.horizon.offers().forAccount(account).limit(200).call()).records, issuer);
  };
  const status = async (guard: string) => guardReport(await c.query(guard, "status", c.asset) as GuardReportValue);
  const missing = async () => replenish(issuer, makerAsks, await asks(marketMaker));

  const steps: RestoreStep[] = [{
    name: "no offer of the attacker", done: async () => !(await asks(attacker.publicKey())).length,
    act: async () => send(`${stage} attacker cancels the offer`, attacker,
      (await asks(attacker.publicKey())).map(offer => ask(issuer, 0n, offer.price_r, String(offer.id)))),
  }, {
    name: "the maker's asks", done: async () => !(await missing()).length,
    act: async () => send(`${stage} maker posts its asks again`, keys.marketMaker, await missing()),
  }, {
    name: "enough trades in 24 h", done: async () => {
      const { trades_24h, volume_24h_usd } = await horizonSnapshot(ctx);
      return trades_24h >= 2 && volume_24h_usd >= scale;
    },
    act: () => c.seed(`${stage} renew demo trades`),
  }];
  for (const feed of ["sdexFeed", "secondaryFeed"] as const) steps.push({
    name: `${feed} at 1.00`, done: async () => {
      const price = await c.query(c.ids[feed], "lastprice", c.asset) as { price: bigint; timestamp: bigint } | null;
      return price?.price === PRICE_ONE && Number(price.timestamp) >= since;
    },
    act: async () => c.call(`${stage} ${feed} set_sep`, "marketMaker", c.ids[feed], "set_sep",
      c.asset, priceArg({ price: PRICE_ONE, timestamp: BigInt(await c.now()) }), u32(14)),
  });
  for (const role of ["navPublisher", "navPublisher2"] as const) steps.push({
    name: `NAV vote of ${role}`, done: async () => {
      const votes = await c.storage("Votes");
      return !!votes && Number((native(votes) as { timestamps: Record<string, bigint> }).timestamps[c.pub[role]] ?? 0) >= since;
    },
    act: () => publishNav(ctx, role, PRICE_ONE, `${stage} NAV ${role}`),
  });
  for (const [name, guard] of Object.entries(guards)) steps.push({
    name: `guard ${name} Normal at 1.00`, done: async () => {
      const { state, reasons, price, timestamp } = await status(guard);
      // A round carries the start of its 300 s.
      return state === "Normal" && !reasons && price === PRICE_ONE && Number(timestamp) >= since - since % 300;
    },
    act: async () => {
      // Without both sides of the book there is no new snapshot. The guards then keep the last one.
      const snapshot = await horizonSnapshot(ctx).catch(() => undefined);
      await (snapshot
        ? c.call(`${stage} post_snapshot ${name}`, "attester", guard, "post_snapshot", c.asset, address(attester), snapshotArg(snapshot))
        : c.call(`${stage} refresh ${name}`, "agent", guard, "refresh", c.asset));
      const { state, reasonNames } = await status(guard);
      if (state !== "Normal") throw new Error(`The guard is ${state} (${reasonNames.join(", ")})`);
    },
  });
  const result = await runSteps(steps);
  report(result);
  return result;
}

// After a run that died: puts everything back without touching the pools.
export async function navRestore() {
  const d: WithNav = loadDeployment();
  if (!d.contracts || !d.blend || !d.blendNav) throw new Error("Run blend -- nav-setup first");
  const record = { asset: d.blend.collateral, transactions: [] } as unknown as Run;
  const chain = connect(record, d);
  patient(chain);
  const left = notRestored(await restore("restore", {
    chain, record, d, attacker: loadBlendKeys().blendAttacker, makerAsks: knownAsks,
    guards: { severalFeeds: d.blendNav.guardWithoutNav, withNav: d.contracts.guard },
  }));
  if (left.length) throw new Error("Not restored: " + left.map(s => `${s.name} (${s.error})`).join(", "));
}
