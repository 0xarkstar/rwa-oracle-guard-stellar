import type { Horizon, rpc, Transaction } from "@stellar/stellar-sdk";
import { expect, it, vi } from "vitest";
import { notRestored, runSteps, type RestoreStep } from "../src/blend/navRestore.js";
import { patientReads, patientSends } from "../src/blend/patient.js";

const now = [0, 0, 0];
// A step whose chain state changes when `act` lands.
function step(name: string, act: (land: () => void, attempt: number) => void) {
  let landed = false;
  let attempts = 0;
  const task = { name, done: vi.fn(async () => landed), act: vi.fn(async () => act(() => { landed = true; }, ++attempts)) };
  return task satisfies RestoreStep;
}

it("restores every step after one that never succeeds", async () => {
  const steps = [
    step("asks", () => { throw new Error("no answer"); }), step("feed", land => land()), step("guard", land => land()),
  ];
  const result = await runSteps(steps, now);
  expect(result).toEqual([
    { name: "asks", restored: false, error: "no answer" }, { name: "feed", restored: true }, { name: "guard", restored: true },
  ]);
  expect(notRestored(result).map(s => s.name)).toEqual(["asks"]);
  expect(steps.map(s => s.act.mock.calls.length)).toEqual([4, 1, 1]);
});

it("tries a step again after the ones it depends on", async () => {
  const feed = step("feed", (land, attempt) => { if (attempt === 1) throw new Error("no answer"); land(); });
  const guard = step("guard", land => { if (feed.act.mock.calls.length === 2) land(); });
  expect(await runSteps([feed, guard], now)).toEqual([{ name: "feed", restored: true }, { name: "guard", restored: true }]);
  expect(guard.act).toHaveBeenCalledTimes(2);
});

it("does not repeat a transaction that landed although its confirmation was lost", async () => {
  const lost = step("asks", land => { land(); throw new Error("no answer"); });
  const second = step("feed", (land, attempt) => { if (attempt === 1) throw new Error("no answer"); land(); });
  expect(await runSteps([lost, second], now)).toEqual([{ name: "asks", restored: true }, { name: "feed", restored: true }]);
  expect(lost.act).toHaveBeenCalledTimes(1);
  expect(second.act).toHaveBeenCalledTimes(2);
});

it("reports the state read at the end, not the state after the step", async () => {
  const steps = [step("asks", land => land()), step("feed", land => land())];
  steps[1].act.mockImplementation(async () => { steps[0].done.mockResolvedValue(false); steps[1].done.mockRejectedValue(new Error("down")); });
  expect(await runSteps(steps, now)).toEqual([
    { name: "asks", restored: false, error: "changed again" }, { name: "feed", restored: null, error: "down" },
  ]);
});

it("repeats reads without an answer, but never a send or a real answer", async () => {
  const post = vi.fn();
  const get = vi.fn();
  const client = { get, post } as unknown as Horizon.Server["httpClient"];
  patientReads(client, now);
  get.mockRejectedValueOnce(new TypeError("fetch failed")).mockRejectedValueOnce({ response: { status: 503 } }).mockResolvedValueOnce("ok");
  expect(await client.get("/")).toBe("ok");
  get.mockReset().mockRejectedValue({ response: { status: 404 } });
  await expect(client.get("/")).rejects.toEqual({ response: { status: 404 } });
  expect(get).toHaveBeenCalledTimes(1);
  post.mockRejectedValue(new TypeError("fetch failed"));
  await expect(client.post("/", { method: "sendTransaction" })).rejects.toThrow("fetch failed");
  expect(post).toHaveBeenCalledTimes(1);
  await expect(client.post("/", { method: "getTransaction" })).rejects.toThrow("fetch failed");
  expect(post).toHaveBeenCalledTimes(1 + 4);
});

it("sends only the same signed transaction again and leaves the outcome to the chain", async () => {
  const tx = { hash: () => Buffer.alloc(32, 1) } as unknown as Transaction;
  const send = vi.fn();
  const server = { sendTransaction: send } as unknown as rpc.Server;
  patientSends(server, now);
  // The first copy landed, so its sequence number is used.
  send.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce({ status: "ERROR", hash: "01" });
  expect(await server.sendTransaction(tx)).toMatchObject({ status: "PENDING", hash: "01" });
  expect(send.mock.calls).toEqual([[tx], [tx]]);
  send.mockReset().mockResolvedValue({ status: "ERROR", hash: "01" });
  expect(await server.sendTransaction(tx)).toMatchObject({ status: "ERROR" });
  send.mockReset().mockRejectedValue(new TypeError("fetch failed"));
  expect(await server.sendTransaction(tx)).toEqual({ status: "PENDING", hash: "01".repeat(32) });
});
