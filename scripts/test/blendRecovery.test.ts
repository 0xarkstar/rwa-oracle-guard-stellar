import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { expect, it, vi } from "vitest";
import { deployOnce } from "../src/blend/chain.js";
import { confirmCause } from "../src/blend/refusal.js";
import { addReserve } from "../src/blend/setup.js";
import fixture from "./fixtures/blend.json" with { type: "json" };

function network() {
  const live = new Set<string>();
  const saved: { id?: string } = {};
  const steps = {
    predict: vi.fn(async () => {
      if (live.has("CPOOL")) throw new Error("HostError: Error(Storage, ExistingValue)");
      return "CPOOL";
    }),
    exists: async (id: string) => live.has(id),
    save: (id: string) => { saved.id = id; },
    deploy: vi.fn(async () => { live.add("CPOOL"); return "CPOOL"; }),
  };
  return { live, saved, steps };
}

it("picks up a deployment whose confirmation was lost", async () => {
  const { saved, steps } = network();
  const land = steps.deploy.getMockImplementation()!;
  steps.deploy.mockImplementationOnce(async () => { await land(); throw new Error("RPC reply lost"); });
  await expect(deployOnce(saved.id, steps)).rejects.toThrow("RPC reply lost");
  expect(saved.id).toBe("CPOOL");
  await expect(deployOnce(saved.id, steps)).resolves.toBe("CPOOL");
  expect(steps.deploy).toHaveBeenCalledTimes(1);
});

it("deploys again when the saved address never landed", async () => {
  const { saved, steps } = network();
  steps.deploy.mockRejectedValueOnce(new Error("RPC submission ERROR"));
  await expect(deployOnce(saved.id, steps)).rejects.toThrow("RPC submission ERROR");
  await expect(deployOnce(saved.id, steps)).resolves.toBe("CPOOL");
  expect(steps.deploy).toHaveBeenCalledTimes(2);
});

it("stops when a deployment lands at another address", async () => {
  const { steps } = network();
  steps.deploy.mockResolvedValueOnce("COTHER");
  await expect(deployOnce(undefined, steps)).rejects.toThrow("COTHER");
});

const events = fixture.refusedDiagnostics.map(e => xdr.DiagnosticEvent.fromXdr(e, "base64"));
const trap = "Error(WasmVm, InvalidAction)";

it("retries missing diagnostics before confirming the cause", async () => {
  const read = vi.fn(async () => events).mockResolvedValueOnce([]);
  await expect(confirmCause(read, trap, 0)).resolves.toMatchObject({ confirmed: true, cause: trap });
  expect(read).toHaveBeenCalledTimes(2);
});

it("does not confirm a cause without diagnostics", async () => {
  const read = vi.fn(async () => []);
  await expect(confirmCause(read, trap, 0)).resolves.toEqual({ confirmed: false, cause: "cause not confirmed", trace: [] });
  expect(read.mock.calls.length).toBeGreaterThan(1);
  await expect(confirmCause(async () => { throw new Error("RPC down"); }, trap, 0)).resolves.toMatchObject({ confirmed: false });
});

it("does not confirm a different cause", async () => {
  await expect(confirmCause(async () => events, "Error(Contract, #1205)", 0))
    .resolves.toMatchObject({ confirmed: false, cause: trap });
});

it("queues a reserve once, also when the first run stopped before setting it", async () => {
  const steps: string[] = [];
  let queued = false, stop = true;
  const c = {
    attempt: async () => queued ? { ok: true as const, value: null } : { ok: false as const, error: "Trap", name: "Trap", raw: "" },
    call: async (label: string) => {
      if (label.startsWith("set") && stop) throw new Error("stopped");
      if (label.startsWith("queue") && queued) throw new Error("Error(Contract, #1200)");
      steps.push(label);
      queued = true;
    },
  };
  const pool = Address.contract(Buffer.alloc(32, 1)).toString();
  const add = () => addReserve(c, Keypair.random(), pool, "reserve", pool, xdr.ScVal.scvVoid());
  await expect(add()).rejects.toThrow("stopped");
  stop = false;
  await add();
  expect(steps).toEqual(["queue reserve", "set reserve"]);
});
