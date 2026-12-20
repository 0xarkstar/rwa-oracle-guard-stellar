import type { Market } from "./market.js";

export type Snapshot = {
  volume_24h_usd: bigint;
  trades_24h: number;
  unique_traders_24h: number;
  depth_usd: bigint;
  ts: bigint;
};

export type Price = { price: bigint; timestamp: bigint };
export type Report = Price & {
  state: ["Normal" | "Caution" | "Halt"];
  reasons: number;
  nav_usd: bigint | null;
  median: bigint | null;
  sources_fresh: number;
  sources_total: number;
};

export type Finding = {
  kind: "LiveStateMismatch" | "ThinMarket" | "WashTrading" | "FalseSnapshot" | "NavMisreport";
  evidence: object;
};

function distance(a: bigint, b: bigint) {
  return a > b ? a - b : b - a;
}

function exceeds(value: bigint, baseline: bigint, bps: number) {
  return distance(value, baseline) * 10_000n > baseline * BigInt(bps);
}

export function liveFindings(stored: Report, live: Report): Finding[] {
  const rank = { Normal: 0, Caution: 1, Halt: 2 };
  if (rank[live.state[0]] <= rank[stored.state[0]]) return [];
  return [{ kind: "LiveStateMismatch", evidence: { stored, live } }];
}

function hasCycle(trades: Market["trades"]) {
  const edges = new Map<string, Set<string>>();
  for (const { baseAccount, counterAccount } of trades) {
    if (!baseAccount || !counterAccount) continue;
    if (!edges.has(baseAccount)) edges.set(baseAccount, new Set());
    edges.get(baseAccount)!.add(counterAccount);
  }
  const path = new Set<string>();
  function visit(account: string): boolean {
    if (path.has(account)) return true;
    path.add(account);
    for (const next of edges.get(account) ?? []) {
      if (visit(next)) return true;
    }
    path.delete(account);
    edges.delete(account);
    return false;
  }
  return [...edges.keys()].some(visit);
}

export function marketFindings({ trades, windowSecs, price, previousPrice, book }: Market, moveBps: number,
  minVolumeUsd: bigint, maxAccounts: number, nav?: bigint, previousMid?: bigint,
  previousQuotes?: { bid: bigint; ask: bigint }): Finding[] {
  const reference = nav ?? previousPrice ?? previousMid;
  const moved = reference !== undefined && price !== null && exceeds(price, reference, moveBps);
  const referenceSource = nav != null ? "nav" : previousPrice != null ? "trade" : previousMid != null ? "book" : null;
  if (!trades.length) {
    if (!moved || !book) return [];
    const bidMove = distance(book.quotes.bid, previousQuotes?.bid ?? reference);
    const askMove = distance(book.quotes.ask, previousQuotes?.ask ?? reference);
    const side = bidMove > askMove || (bidMove === askMove && price < reference) ? "bid" : "ask";
    const depthUsd = book.depth[side];
    return depthUsd < minVolumeUsd ? [{ kind: "ThinMarket", evidence: {
      windowSecs, trades, volumeUsd: 0n, moveBps, price, reference, referenceSource, book, previousQuotes, side, depthUsd,
    } }] : [];
  }
  let selfCross = false;
  let volumeUsd = 0n;
  const accounts = new Set<string>();
  for (const { counterAmount, baseAccount, counterAccount } of trades) {
    if (baseAccount) accounts.add(baseAccount);
    if (counterAccount) accounts.add(counterAccount);
    if (baseAccount && baseAccount === counterAccount) selfCross = true;
    volumeUsd += counterAmount;
  }
  const findings: Finding[] = [];
  const fewAccounts = accounts.size <= maxAccounts && trades.every(t => t.baseAccount && t.counterAccount);
  const evidence = { windowSecs, trades, volumeUsd, moveBps, price, reference, referenceSource,
    distinctAccounts: accounts.size, maxAccounts };
  if (moved && (volumeUsd < minVolumeUsd || fewAccounts)) {
    findings.push({ kind: "ThinMarket", evidence: { ...evidence, minVolumeUsd } });
  }
  if (selfCross || (moved && fewAccounts && hasCycle(trades))) {
    findings.push({ kind: "WashTrading", evidence: { ...evidence, selfCross } });
  }
  return findings;
}

export function snapshotFindings(posted: Snapshot, own: Snapshot, toleranceBps: number,
  compareDepth = true, attester?: string): Finding[] {
  if (posted.ts !== own.ts) return [];
  const fields: (keyof Snapshot)[] = ["volume_24h_usd", "trades_24h", "unique_traders_24h"];
  if (compareDepth) fields.push("depth_usd");
  const differences = fields.filter(key => exceeds(BigInt(posted[key]), BigInt(own[key]), toleranceBps));
  if (!differences.length) return [];
  const observations = Object.fromEntries(fields.map(key => [key, own[key]]));
  return [{ kind: "FalseSnapshot", evidence: { attester, posted, observations, differences, toleranceBps } }];
}

export function navFindings(previous: Price, current: Price, dailyBps: number,
  toleranceBps: number): Finding[] {
  const elapsed = current.timestamp - previous.timestamp;
  if (elapsed < 0n) return [];
  const allowance = BigInt(dailyBps) * elapsed + BigInt(toleranceBps) * 86_400n;
  if (distance(current.price, previous.price) * 10_000n * 86_400n <= previous.price * allowance) return [];
  return [{ kind: "NavMisreport", evidence: { previous, current, dailyBps, toleranceBps } }];
}
