import type { February } from "./february";
import type { Ours } from "./ours";
import type { Main, More, Tested } from "./tests";

export type Order = { test: "pool"; id: string } | { test: "february" } | { test: "ours" };
export type PoolFacts = { id: string; name: string; status: number; time: number; seq: number; tokens: { id: string; symbol: string; usd: number | null }[] };
export type FromWorker =
  | { type: "pool"; pool: PoolFacts }
  | { type: "main"; i: number; main: Tested<Main> }
  | { type: "more"; i: number; more: Tested<More> }
  | { type: "february"; february: February }
  | { type: "ours"; ours: Ours }
  | { type: "done" }
  // "server": a public server did not answer. "address": there is no such pool. "test": the pool could not be read.
  | { type: "failed"; why: "server" } | { type: "failed"; why: "address" | "test"; text: string };

// Starts a test in a worker of its own. The answer stops it.
export function start(order: Order, hear: (message: FromWorker) => void) {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
    if (data.type === "done" || data.type === "failed") worker.terminate();
    hear(data);
  };
  worker.onerror = () => { worker.terminate(); hear({ type: "failed", why: "test", text: "This browser could not run the test." }); };
  worker.postMessage(order);
  return () => worker.terminate();
}
