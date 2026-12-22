import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { guardReport, Scenario } from "./plan.js";

export type Transaction = { step: string; hash: string };
type Guard = ReturnType<typeof guardReport>;
export type WatcherEvent = {
  ts: string; role: string; action: string; result: string; tx?: string | null;
  asset?: unknown; kind?: string | null; id?: string | null; bond?: string | null;
  reward?: string | null; evidence_hash?: string | null; [key: string]: unknown;
};
export type ChallengeSummary = {
  id: string; kind?: string; bond?: string; outcome?: string; reward?: string;
  transactions: { commit?: string; reveal?: string; finalize?: string; outcome?: string };
};
export type Run = {
  scenario: Scenario | "blend-pool"; network: "testnet"; startedAt: string; finishedAt?: string;
  asset: string; contracts: object; markets?: object; consumers?: object;
  transactions: Transaction[]; watcher: WatcherEvent[]; challenges?: ChallengeSummary[];
  guard: { before?: Guard; after?: Guard; restored?: Guard; [stage: string]: Guard | undefined };
  reactions: Record<string, unknown>; observations: Record<string, unknown>;
  status: "incomplete" | "complete"; step: string; cleanupErrors: string[];
};

export function json(record: Run) {
  return JSON.stringify(record, (_, v) => typeof v === "bigint" ? String(v) : v, 2) + "\n";
}

export function recordPath(record: Pick<Run, "scenario" | "startedAt">) {
  return `runs/${record.scenario}-${Date.parse(record.startedAt)}.json`;
}

export function linkRun(text: string, name: Run["scenario"], path: string, transactions: Transaction[]) {
  const links = transactions.map(({ step, hash }) => {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid transaction hash");
    return `[${step} ${hash.slice(0, 8)}](https://stellar.expert/explorer/testnet/tx/${hash})`;
  });
  const marker = `<!-- ${name} -->`;
  const lines = text.split("\n");
  const index = lines.findIndex(line => line.includes(marker));
  if (index < 0) throw new Error("Missing README marker");
  lines[index] = `- **${name}**: ${marker} [record](${path})${links.length ? " · " + links.join(" · ") : ""}`;
  return lines.join("\n");
}

export function summarizeChallenges(events: WatcherEvent[]): ChallengeSummary[] {
  const map = new Map<string, ChallengeSummary>();
  const get = (id: string) => {
    let item = map.get(id);
    if (!item) {
      item = { id, transactions: {} };
      map.set(id, item);
    }
    return item;
  };
  for (const event of events) {
    if (!["commit", "reveal", "finalize", "outcome"].includes(event.action)) continue;
    if (event.id === null || event.id === undefined) continue;
    const item = get(String(event.id));
    if (event.kind) item.kind = String(event.kind);
    if (event.action === "commit" && event.result === "ok" && event.bond != null) item.bond = String(event.bond);
    if (event.action === "outcome") {
      item.outcome = event.result;
      if (event.reward != null) item.reward = String(event.reward);
    }
    if (typeof event.tx === "string" &&
        (event.action === "outcome" || event.result === "ok") &&
        ["commit", "reveal", "finalize", "outcome"].includes(event.action)) {
      item.transactions[event.action as keyof ChallengeSummary["transactions"]] = event.tx;
    }
  }
  return [...map.values()];
}

const defaultRoot = new URL("../../../", import.meta.url);
export function save(record: Run, root = defaultRoot) {
  const path = recordPath(record);
  mkdirSync(new URL("runs/", root), { recursive: true });
  writeFileSync(new URL(path, root), json(record));
  console.log(path, record.status);
  if (record.status === "complete") {
    const file = new URL("README.md", root);
    const links = record.transactions.filter(t => !t.step.startsWith("cleanup") && !t.step.startsWith("create "));
    writeFileSync(file, linkRun(readFileSync(file, "utf8"), record.scenario, path, links));
  }
  return path;
}
