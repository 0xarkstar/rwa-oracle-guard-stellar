import { Account, Keypair, scValToNative as native, type Transaction, xdr } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { Client } from "../src/client.js";
import { deployment } from "../src/config.js";
import { address, asset, i128, price, snapshot, u64, type Asset } from "../src/wire.js";
import fixture from "./fixtures/guard.json" with { type: "json" };

// Testnet ledgers 6339070–6339071. Base64 ScVal XDR from simulations and
// persistent entries for the first registered asset (tUSTRY).
const val = (name: keyof typeof fixture) => xdr.ScVal.fromXdr(fixture[name], "base64");
const a: Asset = native(val("assets"))[0];
const attester = Keypair.fromPublicKey(native(val("Config")).attesters[0]);
const agent = Keypair.fromPublicKey("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
const usd = 10n ** 14n;
const nav = { price: usd, timestamp: 1797717911n, low: usd, high: usd };
const posted = { volume_24h_usd: 2n * usd, depth_usd: 18n * usd, trades_24h: 2,
  unique_traders_24h: 2, ts: 1797717896n };

function clientFixture(signer = attester, checkpoint?: (index: bigint) => xdr.ScVal) {
  const entries = new Map(["Config", "Nav", "Snapshot", "Count"].map(name =>
    [name, val(name as keyof typeof fixture)]));
  const calls: unknown[] = [];
  const server = {
    getLedgers: async ({ startLedger }: { startLedger: number }) => ({
      ledgers: startLedger === 6339071 ? [{ sequence: startLedger, ledgerCloseTime: String(nav.timestamp + 60n) }] : [],
    }),
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      entries: keys.reverse().flatMap(k => {
        if (k.type !== "contractData") throw Error();
        const { key } = k.contractData;
        const [name, , index] = native(key);
        const val = index === undefined ? entries.get(name) : entries.get(name + index) ?? checkpoint?.(index);
        return val ? [{ lastModifiedLedgerSeq: name === "PendingNav" ? 6339071 : 6339070,
          val: { type: "contractData", contractData: { key, val } } }] : [];
      }),
    }),
    getAccount: async (source: string) => new Account(source, "0"),
    simulateTransaction: async (tx: Transaction) => {
      const op = tx.operations[0];
      if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw Error();
      const { functionName, args } = op.func.invokeContract;
      const method = functionName.toString();
      calls.push([tx.source, method, ...args]);
      if (!(method in fixture)) throw Error("stop before signing");
      return { transactionData: {}, result: { retval: val(method as keyof typeof fixture) } };
    },
  };
  const client = new Client(server as unknown as Client["server"], deployment(),
    { agent, attester: signer, marketMaker: agent });
  return { client, entries, calls };
}

it("reads setup, the asset list, stored and live reports and the matching round", async () => {
  const { client } = clientFixture();
  expect(await client.setup_finalized()).toBe(true);
  expect(await client.assets()).toContainEqual(a);
  const round = { price: usd, timestamp: 1797717900n, reasons: 0, state: ["Normal"] };
  expect(await client.status(a)).toMatchObject({ ...round, nav_usd: usd });
  expect(await client.evaluate(a)).toMatchObject({ state: ["Halt"], median: null, reasons: 0x4002 });
  expect(await client.round_at(a, round.timestamp)).toEqual(round);
});

it("separates accepted NAV, pending jumps and the preceding checkpoint", async () => {
  const { client, entries } = clientFixture();
  const first = await client.inputs(a);
  expect(first.nav).toEqual(nav);
  expect(first.pending ?? null).toEqual(native(val("pending_nav")));
  expect(first.previous).toBeUndefined();
  const pending = { price: 2n * usd, timestamp: nav.timestamp + 5n };
  const previous = { price: usd - 1n, timestamp: nav.timestamp - 10n };
  entries.set("PendingNav", price(pending));
  entries.set("Count", u64(86405n));
  entries.set("Checkpoint1", price(previous));
  const latest = { price: usd, timestamp: nav.timestamp + 1n };
  entries.set("Checkpoint2", price(latest));
  expect(await client.inputs(a)).toMatchObject({ nav, previous, latest, pending });
});

it("uses the pending write ledger and the last checkpoint at or before its 24h cutoff", async () => {
  const { client, entries } = clientFixture();
  const timestamp = nav.timestamp + 60n;
  const pending = { price: 2n * usd, timestamp: nav.timestamp - 1n };
  entries.set("PendingNav", price(pending));
  const points = [-90_000n, -86_400n, -86_399n, -10n].map(offset => ({ price: usd, timestamp: timestamp + offset }));
  points.forEach((point, index) => entries.set("Checkpoint" + index, price(point)));
  entries.set("Count", u64(4n));
  const inputs = await client.inputs(a);
  expect(await inputs.pendingBounds()).toEqual({
    anchor: points[1], latest: points[3], current: { price: pending.price, timestamp },
  });
  entries.set("Count", u64(1n));
  entries.set("Checkpoint0", price(points[3]));
  const single = await client.inputs(a);
  expect(await single.pendingBounds()).toMatchObject({ anchor: points[3], latest: points[3] });
});

it("finds the rolling anchor across the checkpoint ring wrap", async () => {
  const timestamp = nav.timestamp + 60n;
  // Count 86405 leaves slots 3..86401,0,1,2 in chronological order.
  const { client, entries } = clientFixture(attester, index => price({
    price: usd, timestamp: timestamp - 2n * (1n + (86_402n + 2n - index) % 86_402n),
  }));
  entries.set("Count", u64(86_405n));
  entries.set("PendingNav", price({ price: 2n * usd, timestamp: nav.timestamp }));
  const inputs = await client.inputs(a);
  expect(await inputs.pendingBounds()).toMatchObject({
    anchor: { timestamp: timestamp - 86_400n }, latest: { timestamp: timestamp - 2n },
  });
});

it("keeps the full address map even when the reporter has not posted", async () => {
  const { client, entries } = clientFixture(agent);
  const other = { ...posted, trades_24h: 8 };
  expect(await client.inputs(a)).toMatchObject({ snapshots: { [attester.publicKey()]: posted } });
  entries.set("Snapshot", xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: address(agent.publicKey()), val: snapshot(other) }),
    new xdr.ScMapEntry({ key: address(attester.publicKey()), val: snapshot(posted) }),
  ]));
  expect(await client.inputs(a)).toMatchObject({
    snapshots: { [agent.publicKey()]: other, [attester.publicKey()]: posted }, posted: other,
  });
});

it("selects the posting attester's snapshot and supplies the signer in both write ABIs", async () => {
  const { client, calls } = clientFixture();
  expect((await client.inputs(a)).posted).toEqual(posted);
  expect((await clientFixture(agent).client.inputs(a)).posted).toBeUndefined();
  await expect(client.post_snapshot(a, posted)).rejects.toThrow("stop before signing");
  const publisher = Keypair.fromPublicKey(native(val("Config")).nav.publishers[0]);
  await expect(client.publish_nav(a, nav, publisher)).rejects.toThrow("stop before signing");
  expect(calls).toEqual([
    [attester.publicKey(), "post_snapshot", asset(a), address(attester.publicKey()), snapshot(posted)],
    [publisher.publicKey(), "publish_nav", asset(a), address(publisher.publicKey()), i128(usd), u64(nav.timestamp)],
  ]);
});
