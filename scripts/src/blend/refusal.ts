import { setTimeout as wait } from "node:timers/promises";
import { scValToNative, StrKey, type xdr } from "@stellar/stellar-sdk";

// pool/src/errors.rs in blend-contracts-v2.
const poolErrors: Record<number, string> = {
  1200: "BadRequest", 1204: "StatusNotAllowed", 1205: "InvalidHf", 1206: "InvalidPoolStatus",
  1207: "InvalidUtilRate", 1208: "MaxPositionsExceeded", 1210: "InvalidPrice", 1212: "AuctionInProgress",
  1220: "ExceededSupplyCap", 1223: "ReserveDisabled", 1224: "MinCollateralNotMet",
};

// A Blend refusal is either a numbered PoolError or, when lastprice returns
// None, a trap: load_price calls unwrap_optimized, which carries no code.
export function refusal(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  const [, type, value] = /HostError: Error\((\w+), #?(\w+)\)/.exec(text) ?? [];
  if (!type) throw new Error("Not a contract refusal: " + text.slice(0, 300));
  const code = /^\d+$/.test(value) ? Number(value) : value;
  return { error: `Error(${type}, ${typeof code === "number" ? "#" : ""}${code})`,
    name: type === "Contract" && typeof code === "number" ? poolErrors[code] ?? "Unknown"
      : type === "WasmVm" && value === "InvalidAction" ? "Trap" : "HostError" };
}

// What the network's own execution did, from the diagnostic events of a failed transaction.
export function trace(events: xdr.DiagnosticEvent[]) {
  const steps: { call?: string; contract?: string; returned?: unknown; error?: string; message?: unknown }[] = [];
  for (const { event: { body: { value: { topics, data } } } } of events) {
    const [kind, second, third] = topics;
    const name = kind.type === "scvSymbol" ? scValToNative(kind) : undefined;
    if (name === "fn_call") {
      steps.push({ call: scValToNative(third), contract: StrKey.encodeContract(scValToNative(second)) });
    } else if (name === "fn_return") {
      steps.push({ call: scValToNative(second), returned: scValToNative(data) ?? null });
    } else if (name === "error" && second.type === "scvError") {
      const { type, code, value } = scValToNative(second) as { type: string; code: number; value?: string; errorType?: string };
      const system = second.error.type.replace("sce", "");
      steps.push({
        error: type === "contract" ? `Error(Contract, #${code})` : `Error(${system}, ${value!.replace("scec", "")})`,
        message: scValToNative(data),
      });
    }
  }
  return steps;
}

// A failed transaction only proves the refusal once its own diagnostics name
// the simulated error. RPC may not serve them at once, or at all.
export async function confirmCause(read: () => Promise<xdr.DiagnosticEvent[]>, expected: string, pauseMs = 3000) {
  let steps: ReturnType<typeof trace> = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await wait(pauseMs);
    steps = trace(await read().catch(() => []));
    const cause = steps.find(step => step.error)?.error;
    if (cause) return { confirmed: cause === expected, cause, trace: steps };
  }
  return { confirmed: false, cause: "cause not confirmed", trace: steps };
}
