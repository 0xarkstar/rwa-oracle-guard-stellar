import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SubmitError, type Client } from "../src/client.js";
import { deployment } from "../src/config.js";
import { observe, sync } from "../src/desk.js";
import { mirror } from "../src/mirror.js";
import { Journal } from "../src/state.js";
import { deploymentFile } from "./fixtures/deployment.js";

let journal: Journal;
beforeEach(() => {
  vi.useFakeTimers({ now: 1_797_973_472_000 });
  journal = new Journal(pathToFileURL(mkdtempSync(tmpdir() + "/observe-") + "/"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(journal.root, { recursive: true });
});

function fixture(collateralPrice: { contract: string; asset: string } | undefined = { contract: "P", asset: "dUSTRY" }) {
  const call = vi.fn(async (..._: unknown[]) => ({ hash: "tx", value: undefined, ts: 1 }));
  const client = { ids: { collateralPrice }, observe: call } as unknown as Client;
  // A new journal each time, as after a restart of the keeper.
  return { call, client, run: () => observe(client, new Journal(journal.root)) };
}

it("observes once every 300 seconds, also across restarts", async () => {
  const { call, run } = fixture();
  expect(await run()).toBe(true);
  expect(call.mock.calls).toEqual([["P", ["Stellar", "dUSTRY"]]]);
  vi.advanceTimersByTime(299_999);
  await run();
  expect(call).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  await run();
  expect(call).toHaveBeenCalledTimes(2);
});

it("logs a failed call and tries again on the next pass", async () => {
  const { call, run } = fixture();
  call.mockRejectedValueOnce(new SubmitError("lost", "failed"));
  expect(await run()).toBe(false);
  expect(await run()).toBe(true);
  expect(new Journal(journal.root).events).toMatchObject([
    { role: "keeper", action: "observe", tx: "lost", result: "failed" }, { action: "observe", tx: "tx", result: "ok" }]);
});

it("does nothing without an address and rejects half a configuration", async () => {
  const { call, client } = fixture();
  client.ids.collateralPrice = undefined;
  expect(await observe(client, journal)).toBe(true);
  expect(call).not.toHaveBeenCalled();
  const file = new URL("testnet.json", journal.root);
  const write = (collateralPrice: object) => writeFileSync(file, JSON.stringify({ ...deploymentFile, collateralPrice }));
  write({ contract: "P", asset: "A" });
  expect(deployment(file).collateralPrice).toEqual({ contract: "P", asset: "A" });
  write({ contract: "P" });
  expect(() => deployment(file)).toThrow("collateralPrice.asset");
});

function deskFixture() {
  const price = { price: 108304283486373n, timestamp: 1_797_973_200n };
  const feeds: Record<string, typeof price | null> = { M: null, V: null };
  const ids = { desk: "D" as string | undefined, mirror: { market: "M", publishedValue: "V" } };
  const client = {
    ids, server: { getLatestLedger: async () => ({ closeTime: "1797973472" }) },
    feed_price: vi.fn(async (id: string) => feeds[id]),
    set_mirror: vi.fn(async (id: string, data: typeof price) => {
      feeds[id] = data;
      return { hash: "tx", value: undefined, ts: 1 };
    }),
    sync: vi.fn(async (_: string) => ({ hash: "tx", value: undefined, ts: 1 })),
  };
  const real = client as unknown as Client;
  return { price, feeds, ids, client,
    run: () => sync(real, new Journal(journal.root)),
    copy: () => mirror(real, new Journal(journal.root), async () => price) };
}

it("syncs the desk once when a mirrored price has changed and repeats a failed call", async () => {
  const { price, feeds, ids, client, run } = deskFixture();
  feeds.M = price;
  expect(await run()).toBe(true);
  expect(client.sync).not.toHaveBeenCalled();
  feeds.V = price;
  client.sync.mockRejectedValueOnce(new SubmitError("lost", "failed"));
  expect(await run()).toBe(false);
  expect(await run()).toBe(true);
  expect(await run()).toBe(true);
  expect(client.sync.mock.calls).toEqual([["D"], ["D"]]);
  feeds.M = { ...price, timestamp: price.timestamp + 300n };
  client.feed_price.mockRejectedValueOnce(new Error("down"));
  expect(await run()).toBe(false);
  await run();
  expect(client.sync).toHaveBeenCalledTimes(3);
  feeds.M = price;
  ids.desk = undefined;
  await run();
  expect(client.sync).toHaveBeenCalledTimes(3);
});

it("syncs a mirror write that lands after the keeper stopped waiting", async () => {
  const { price, feeds, client, run, copy } = deskFixture();
  feeds.M = feeds.V = { ...price, timestamp: price.timestamp - 300n };
  await run();
  client.set_mirror.mockRejectedValue(new SubmitError("late", "unconfirmed"));
  expect(await copy()).toBe(false);
  await run();
  expect(client.sync).toHaveBeenCalledTimes(1);
  feeds.M = feeds.V = price;
  expect(await copy()).toBe(true);
  await run();
  expect(client.sync).toHaveBeenCalledTimes(2);
});
