export type GuardReport = {
  state: string; reasonNames: string[]; price: string; nav_usd: string | null; median: string | null; timestamp: string;
};
// A consumer's answer. Prices and amounts are the contracts' integers as text.
export type RawReaction = {
  status: string; side?: string; price?: string; reason?: string; reasons?: string[]; amount?: string;
};
export type WatcherEvent = {
  ts: string; role: string; action: string; result: string; tx: string | null;
  asset: [string, string] | null; kind: string | null; id?: string; bond: string | null; reward: string | null;
  evidence_hash: string | null; depth?: string; mid?: string; amount?: string;
};
export type ChallengeSummary = {
  id: string; kind?: string; bond?: string; outcome?: string; reward?: string;
  transactions: { commit?: string; reveal?: string; finalize?: string; outcome?: string };
};
type Snapshot = {
  volume_24h_usd: string; trades_24h: number; unique_traders_24h: number; depth_usd: string;
};
export type Run = {
  scenario: string; status: string; startedAt: string; finishedAt: string; asset: string;
  contracts: { challenge: string };
  markets?: { guard: string; naive: string } | null;
  consumers?: { optionSeries: { guard: string; naive: string } } | null;
  transactions: { step: string; hash: string }[];
  watcher: WatcherEvent[];
  challenges: ChallengeSummary[];
  guard: Partial<Record<"before" | "live" | "after" | "challenged" | "expiry" | "band" | "restored", GuardReport>>;
  reactions: Record<string, RawReaction>;
  observations: {
    "prediction.naive.claim"?: { side: string; winner: string; amount: string };
    "nav.disagree"?: { fake: string; honest: string };
    "nav.within_band"?: { fake: string; honest: string; after: string; shiftBps: number };
    attester?: { fake: Snapshot; horizon: Snapshot };
    cetes?: {
      now: number; sessionOpen: boolean;
      simulated: { anchor: string; median: string; limitBps: number; reasons: string[] };
    };
  };
};

const files = import.meta.glob<Run>("../../../runs/*.json", { eager: true, import: "default" });

const records = Object.entries(files).map(([file, run]) => ({ path: file.replace("../../../", ""), run }));
// Records the page has no screen for yet. They are left out, not reported as broken.
export const withoutScreen = (run: Run) => run?.scenario === "blend-nav";
export const runs = records.filter(({ run }) => !withoutScreen(run));
export const laterRuns = records.filter(({ run }) => withoutScreen(run));
