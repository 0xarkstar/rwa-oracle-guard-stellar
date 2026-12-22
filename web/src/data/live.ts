import {
  Account, Address, Contract, rpc, scValToNative as native, TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";
import { reasons } from "../../../shared/guard";
import { assetCode, assets, deployment, type Asset } from "./deployment";
import { token, usd } from "./format";
import { runs } from "./runs";
import times from "./tx-times.json";

export type GuardState = "Normal" | "Caution" | "Halt";
// Halted rounds carry no price: the contract stores 0 and serves nothing.
export type Round = { ts: number; price: string | null; state: GuardState; reasons: string[] };
export type Snapshot = {
  volume24hUsd: string; trades24h: number; uniqueTraders24h: number; depthUsd: string; ts: number;
};
export type Schedule = { always_open: boolean; weekday_mask: number; open_minute: number; close_minute: number };
// A read-only `evaluate`: what the guard would store if somebody refreshed it now.
export type Check = Pick<BoardAsset, "state" | "reasons" | "price" | "nav" | "median">;
export type BoardAsset = {
  code: string; state: GuardState; reasons: string[];
  // While the state is Halt this is the last usable price, kept for diagnosis and not served.
  price: string | null;
  nav: string | null; median: string | null; fresh: number; total: number;
  roundTs: number;
  bandBps: { caution: number; halt: number } | null; dispersionBps: number;
  navTs: number | null; navMaxAgeSecs: number | null; schedule: Schedule;
  check: Check | null;
  rounds: Round[]; snapshot: Snapshot | null;
};
// `missing` lists the parts that could not be read while the rest of the section is good.
export type Missing = { what: string; reason: string };
export type Board = { readAt: number; assets: BoardAsset[]; missing: Missing[] };
export type Challenge = {
  id: string; asset: string; kind: string | null; status: string; bond: string; reward: string | null;
  openedTs: number; revealedTs: number | null; closedTs: number | null; deadlineTs: number | null;
  // A live mismatch is settled inside the reveal, so finalize is then the reveal itself.
  txs: { commit?: string; reveal?: string; finalize?: string };
};
export type Challenges = { pool: string; challenges: Challenge[]; missing: Missing[] };
export type Reaction = { status: string; side?: string; price?: string; reason?: string; reasons?: string[] };
export type ConsumerSide = {
  id: string; rule: string;
  // perp_lite markets have no status on chain, only a vault and one position per account.
  status: Reaction | null; vault: string | null; question: string | null;
  // Whether this project's trading account holds a position. Null where there are no positions.
  open: boolean | null;
};
export type Consumer = {
  name: "prediction_market" | "perp_lite" | "option_lite"; contract: string;
  guard: ConsumerSide | null; naive: ConsumerSide | null;
};
export type Consumers = { consumers: Consumer[]; missing: Missing[] };
export type Section<T> = { ok: true; value: T } | { ok: false; reason: string };

type Server = Pick<rpc.Server, "getLedgerEntries" | "getEvents" | "getHealth" | "simulateTransaction">;
type StoredReport = {
  state: [GuardState]; reasons: number; price: bigint; nav_usd: bigint | null; median: bigint | null;
  sources_fresh: number; sources_total: number; timestamp: bigint;
};
type StoredRound = { state: [GuardState]; reasons: number; price: bigint; timestamp: bigint };
type StoredConfig = {
  nav: { max_age_secs: bigint } | null; attesters: string[]; schedule: Schedule;
  thresholds: { nav_dev_caution_bps: number; nav_dev_halt_bps: number; max_dispersion_bps: number };
};
type StoredSnapshot = {
  volume_24h_usd: bigint; trades_24h: number; unique_traders_24h: number; depth_usd: bigint; ts: bigint;
};
type StoredChallenge = {
  asset: Asset; bond: bigint; ledger: number; committed_at: bigint; revealed_at: bigint; phase: [string];
  claim: ["Hidden"] | ["Revealed", ["LiveStateMismatch"] | ["Evidence", { kind: string }]];
};
type Windows = { reveal_max_secs: bigint; dispute_window_secs: bigint; resolve_timeout_secs: bigint };

const symbol = (name: string) => xdr.ScVal.scvSymbol(name);
const u64 = (n: bigint | string) => xdr.ScVal.scvU64(BigInt(n));
const assetVal = ([tag, id]: Asset) =>
  xdr.ScVal.scvVec([symbol(tag), tag === "Stellar" ? Address.fromString(id).toScVal() : symbol(id)]);
// The SDK throws RPC errors as plain { code, message } objects.
const message = (error: unknown) => (error as { message?: string } | null)?.message ?? String(error);

function stored(contract: string, name: string, ...args: xdr.ScVal[]) {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Contract(contract).address().toScAddress(),
    key: xdr.ScVal.scvVec([symbol(name), ...args]), durability: xdr.ContractDataDurability.persistent,
  }));
}

// One request for all keys. A key without an entry gives undefined at its index.
async function readAll(server: Server, keys: xdr.LedgerKey[]): Promise<unknown[]> {
  const { entries } = await server.getLedgerEntries(...keys);
  const found = new Map(entries.map(({ key, val }) => [key.toXdr("base64"), val]));
  return keys.map(key => {
    const data = found.get(key.toXdr("base64"));
    return data?.type === "contractData" ? native(data.contractData.val) : undefined;
  });
}

// The guard takes the smallest value of each field over its attesters. Unlike the
// guard this keeps old reports, so the screen can still show the last one with its time.
function attested(config: StoredConfig, posted: Record<string, StoredSnapshot> | undefined): Snapshot | null {
  const reports = config.attesters.flatMap(address => posted?.[address] ?? []);
  if (!reports.length) return null;
  const least = <T extends bigint | number>(values: T[]) => values.reduce((a, b) => b < a ? b : a);
  return {
    volume24hUsd: usd(least(reports.map(r => r.volume_24h_usd))),
    trades24h: least(reports.map(r => r.trades_24h)),
    uniqueTraders24h: least(reports.map(r => r.unique_traders_24h)),
    depthUsd: usd(least(reports.map(r => r.depth_usd))),
    ts: Number(least(reports.map(r => r.ts))),
  };
}

const priced = (price: bigint) => price > 0n ? usd(price) : null;
const summary = (r: StoredReport): Check => ({
  state: r.state[0], reasons: reasons(r.reasons), price: priced(r.price),
  // The SDK leaves an empty Option undefined in some versions, so both count as none.
  nav: r.nav_usd == null ? null : usd(r.nav_usd), median: r.median == null ? null : usd(r.median),
});

async function evaluate(server: Server, asset: Asset): Promise<Check> {
  // Nothing is signed or sent. A fixed sequence and no time bounds keep the request the same every time.
  const tx = new TransactionBuilder(new Account(deployment.publicKeys.distributor, "0"), {
    fee: "100", networkPassphrase: deployment.networkPassphrase,
  }).addOperation(new Contract(deployment.contracts.guard).call("evaluate", assetVal(asset))).setTimeout(0).build();
  const answer = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(answer) || !answer.result) throw new Error("The guard's live check failed");
  return summary(native(answer.result.retval));
}

export async function readBoard(server: Server, readAt: number): Promise<Board> {
  const names = ["Latest", "History", "Config", "Snapshot", "Nav"];
  const [values, checks] = await Promise.all([
    readAll(server, assets.flatMap(({ asset }) =>
      names.map(name => stored(deployment.contracts.guard, name, assetVal(asset))))),
    Promise.all(assets.map(({ asset }) => section(evaluate(server, asset)))),
  ]);
  const board: Board = { readAt, assets: [], missing: [] };
  assets.forEach(({ code }, i) => {
    const [latest, history, config, snapshots, nav] = values.slice(i * names.length) as [
      StoredReport?, StoredRound[]?, StoredConfig?, Record<string, StoredSnapshot>?, { timestamp: bigint }?];
    if (!latest || !history || !config) {
      board.missing.push({ what: code, reason: "The guard has no stored round for this asset" });
      return;
    }
    const check = checks[i];
    if (!check.ok) board.missing.push({ what: `Live check of ${code}`, reason: check.reason });
    const { nav_dev_caution_bps: caution, nav_dev_halt_bps: halt, max_dispersion_bps } = config.thresholds;
    board.assets.push({
      code, ...summary(latest), fresh: latest.sources_fresh, total: latest.sources_total,
      roundTs: Number(latest.timestamp),
      bandBps: config.nav ? { caution, halt } : null, dispersionBps: max_dispersion_bps,
      navTs: nav ? Number(nav.timestamp) : null,
      navMaxAgeSecs: config.nav ? Number(config.nav.max_age_secs) : null, schedule: config.schedule,
      check: check.ok ? check.value : null,
      rounds: history.map(r => ({
        ts: Number(r.timestamp), price: priced(r.price),
        state: r.state[0], reasons: reasons(r.reasons),
      })),
      snapshot: attested(config, snapshots),
    });
  });
  return board;
}

function deadline(r: StoredChallenge, w: Windows) {
  switch (r.phase[0]) {
    case "Committed": return Number(r.committed_at + w.reveal_max_secs);
    case "Open": return Number(r.revealed_at + w.dispute_window_secs);
    case "Disputed": return Number(r.revealed_at + w.dispute_window_secs + w.resolve_timeout_secs);
    default: return null;
  }
}

type History = Pick<Challenge, "reward" | "closedTs" | "txs">;
const empty = (): History => ({ reward: null, closedTs: null, txs: {} });

// Records of runs against this challenge contract. One that is broken is left out.
const challengeRuns = () => runs.filter(({ run }) => run?.contracts?.challenge === deployment.contracts.challenge && run.challenges);

// Run records outlive the week of events that RPC keeps.
function recorded(): Map<string, History> {
  return new Map(challengeRuns()
    .flatMap(({ run }) => run.challenges)
    // An unfinished record has no closing transaction. The chain then tells the rest.
    .flatMap(({ id, reward, transactions: { commit, reveal, finalize, outcome } }) => {
      // A later run logs the outcomes of earlier challenges again, without their other transactions.
      if (!commit) return [];
      const closing = finalize ?? outcome;
      const closed = closing && (times as Record<string, { ts: number }>)[closing];
      return closed ? [[id, {
        reward: reward === undefined ? null : token(reward), closedTs: closed.ts, txs: { commit, reveal, finalize: closing },
      }]] : [];
    }));
}

const closing = new Set(["finalize", "expire", "refund"]);
// The upper 32 bits of a cursor are the last ledger the node looked at.
const scanned = (cursor: string) => Number(BigInt(cursor.split("-")[0]) >> 32n);

async function fromEvents(server: Server, id: string, startLedger: number): Promise<History> {
  const filters = [{
    type: "contract" as const, contractIds: [deployment.contracts.challenge],
    topics: [["*", u64(id).toXdr("base64"), "**"]],
  }];
  const result = empty();
  // A node keeps about a week and refuses an older start.
  const { oldestLedger } = await server.getHealth();
  let page = await server.getEvents({ startLedger: Math.max(startLedger, oldestLedger), filters });
  while (true) {
    for (const { topic, value, txHash, ledgerClosedAt } of page.events) {
      const name: string = native(topic[0]);
      if (name === "commit" || name === "reveal") result.txs[name] = txHash;
      if (!closing.has(name)) continue;
      result.txs.finalize = txHash;
      result.closedTs = Date.parse(ledgerClosedAt) / 1000;
      if (name === "finalize") result.reward = token(native(value).reward);
      return result;
    }
    // One request looks at no more than 10,000 ledgers.
    const { cursor } = page;
    if (scanned(cursor) >= page.latestLedger) return result;
    page = await server.getEvents({ cursor, filters });
    if (page.cursor === cursor) return result;
  }
}

// The challenges in the run records, for when testnet does not answer.
export function recordedChallenges(): Challenge[] {
  const at = (hash?: string) => hash === undefined ? null : (times as Record<string, { ts: number }>)[hash]?.ts ?? null;
  return challengeRuns().flatMap(({ run }) =>
    run.challenges.flatMap(({ id, kind, bond, outcome, reward, transactions: { commit, reveal, finalize, outcome: judged } }) => {
      const openedTs = at(commit), closedTs = at(finalize ?? judged);
      if (openedTs === null || closedTs === null || !bond || !outcome) return [];
      return [{
        id, asset: assetCode(run.asset), kind: kind ?? null, status: outcome, bond: token(bond),
        reward: reward === undefined ? null : token(reward), openedTs, revealedTs: at(reveal), closedTs, deadlineTs: null,
        txs: { commit, reveal, finalize: finalize ?? judged },
      }];
    }));
}

// Closed challenges never change, so later reads of the page reuse what the first one found.
const settled = recorded();

export async function readChallenges(server: Server, known = settled): Promise<Challenges> {
  const { challenge } = deployment.contracts;
  const { entries: [entry] } = await server.getLedgerEntries(new Contract(challenge).getFootprint());
  const instance = entry?.val.type === "contractData" && entry.val.contractData.val;
  if (!instance || instance.type !== "scvContractInstance") throw new Error("Missing challenge contract instance");
  const fields = new Map(instance.instance.storage?.map(e => [native(e.key)[0], native(e.val)]));
  const windows: Windows | undefined = fields.get("Config");
  if (!windows) throw new Error("The challenge contract is not initialized");

  const ids = Array.from({ length: Number(fields.get("LastId") ?? 0) }, (_, i) => String(i + 1));
  const records: (StoredChallenge | undefined)[] = [];
  // RPC takes at most 200 keys per request.
  for (let i = 0; i < ids.length; i += 200) {
    const keys = ids.slice(i, i + 200).map(id => stored(challenge, "Record", u64(id)));
    records.push(...await readAll(server, keys) as typeof records);
  }
  const missing: Missing[] = [];
  const challenges = await Promise.all(ids.map(async (id, i): Promise<Challenge | undefined> => {
    const r = records[i];
    if (!r) {
      missing.push({ what: `Challenge ${id}`, reason: "The record is no longer stored" });
      return;
    }
    // The phase on chain decides whether a record may tell the ending.
    const open = ["Committed", "Open", "Disputed"].includes(r.phase[0]);
    const history = (open ? undefined : known.get(id)) ?? await fromEvents(server, id, r.ledger).catch((error): History => {
      missing.push({ what: `Challenge ${id} transactions`, reason: message(error) });
      return empty();
    });
    if (history.closedTs !== null) known.set(id, history);
    const claim = r.claim[0] === "Revealed" ? r.claim[1] : undefined;
    return {
      id, asset: assetCode(r.asset[1]), kind: claim?.[0] === "Evidence" ? claim[1].kind : claim?.[0] ?? null,
      status: r.phase[0], bond: token(r.bond), openedTs: Number(r.committed_at),
      revealedTs: r.revealed_at ? Number(r.revealed_at) : null,
      deadlineTs: deadline(r, windows), ...history,
    };
  }));
  return { pool: token(fields.get("Pool") ?? 0n), challenges: challenges.filter(c => c !== undefined), missing };
}

// The fixed rules from the README table "Live on testnet".
const rules = {
  prediction_market: "Settles only on a Normal round inside the settlement window",
  perp_lite: "Open and liquidation need a Normal round; close also accepts Caution",
  option_lite: "Settles only on a Normal round from the expiry bucket within the settlement window",
};
const naiveRule = "Reads the SEP-40 price directly and ignores the guard's state";

function reaction([status, detail, price]: [string, (bigint | [string, number?])?, bigint?]): Reaction {
  if (typeof detail === "bigint") return { status, price: usd(detail) };
  if (!detail) return { status };
  if (status === "Settled" && price !== undefined) return { status, side: detail[0], price: usd(price) };
  return { status, reason: detail[0], ...(detail[1] !== undefined && { reasons: reasons(detail[1]) }) };
}

export async function readConsumers(server: Server): Promise<Consumers> {
  const { contracts, consumers: ids, markets } = deployment;
  const list = [
    { name: "prediction_market", contract: contracts.predictionMarket, key: "Market", ids: markets },
    { name: "perp_lite", contract: ids.perpLite, key: "Market", ids: ids.perpMarkets },
    { name: "option_lite", contract: ids.optionLite, key: "Series", ids: ids.optionSeries },
  ] as const;
  const sides = ["guard", "naive"] as const;
  const trader = Address.fromString(deployment.publicKeys.distributor).toScVal();
  const values = await readAll(server, [
    ...list.flatMap(c => sides.map(side => stored(c.contract, c.key, u64(c.ids[side])))),
    ...sides.map(side => stored(ids.perpLite, "Position", u64(ids.perpMarkets[side]), trader)),
  ]);
  const missing: Missing[] = [];
  const consumers = list.map(({ name, contract, ids }, i): Consumer => {
    const [guard, naive] = sides.map((side, j): ConsumerSide | null => {
      const value = values[i * sides.length + j] as
        { status?: Parameters<typeof reaction>[0]; vault?: bigint; spec: { question?: string } } | undefined;
      if (!value) {
        missing.push({ what: `${name} ${side} ${ids[side]}`, reason: "Not stored on chain" });
        return null;
      }
      return {
        id: ids[side], rule: side === "guard" ? rules[name] : naiveRule,
        status: value.status ? reaction(value.status) : null,
        vault: value.vault === undefined ? null : token(value.vault), question: value.spec.question ?? null,
        open: name === "perp_lite" ? values[list.length * sides.length + j] !== undefined : null,
      };
    });
    return { name, contract, guard, naive };
  });
  return { consumers, missing };
}

async function section<T>(read: Promise<T>): Promise<Section<T>> {
  try {
    return { ok: true, value: await read };
  } catch (error) {
    return { ok: false, reason: message(error) };
  }
}

export async function loadLive(
  server: Server = new rpc.Server(deployment.rpcUrl, { timeout: 15_000 }),
  now = Math.floor(Date.now() / 1000),
) {
  const [board, challenges, consumers] = await Promise.all([
    section(readBoard(server, now)), section(readChallenges(server)), section(readConsumers(server)),
  ]);
  return { board, challenges, consumers };
}
export type Live = Awaited<ReturnType<typeof loadLive>>;
