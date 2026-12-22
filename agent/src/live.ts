import { mkdirSync, writeFileSync } from "node:fs";
import { rpc } from "@stellar/stellar-sdk";
import { reasons } from "../../shared/guard.js";
import { Challenges } from "./challenges.js";
import { Client } from "./client.js";
import { assetNames, deployment, keys, namedAsset, settings, SetupError } from "./config.js";
import { liveFindings, type Report } from "./detect.js";
import { Journal } from "./state.js";
import type { Asset } from "./wire.js";

const repository = new URL("../../", import.meta.url);

function report(r: Report) {
  return { ...r, state: r.state[0], reasonNames: reasons(r.reasons) };
}

export class NotStricter extends Error {}
export class PendingClaim extends Error {}

// Longer than the 180-second time bound of a commit transaction.
const commitExpirySecs = 240;

// A crash between commit and reveal leaves a bonded claim that a new one would duplicate.
async function checkPending(client: Client, journal: Journal, asset: Asset) {
  const settled = new Set(journal.events.filter(e => e.action === "outcome").map(e => e.evidence_hash));
  const claims = new Map([...journal.pending].filter(([, p]) => p.kind === "LiveStateMismatch" && !settled.has(p.hash)));
  if (!claims.size) return;
  for (let { last: id } = await client.challenges(); id > 0n && claims.size; id--) {
    const { commitment, phase: [phase], asset: [tag, value] } = await client.get(id);
    const digest = Buffer.from(commitment).toString("hex");
    const claim = claims.get(digest);
    if (!claim) continue;
    if (phase === "Committed" && tag === asset[0] && value === asset[1]) {
      throw new PendingClaim(`Challenge ${id} from commit transaction ${claim.tx} still waits for its reveal. ` +
        "Run npm --prefix agent run once to reveal it, or to expire it after the deadline");
    }
    claims.delete(digest);
  }
  for (const claim of claims.values()) {
    if (journal.secondsSinceReserved(claim) > commitExpirySecs) continue;
    if ((await client.server.getTransaction(claim.tx)).status === "FAILED") continue;
    throw new PendingClaim(`Commit transaction ${claim.tx} of an earlier claim can still be confirmed. Try again in a few minutes`);
  }
}

// Files, reveals and settles one LiveStateMismatch. The record has the shape of
// the attack replay records in scripts/src/attack/record.ts.
export async function challengeLive(client: Client, journal: Journal, asset: Asset, maxBond: bigint, root = repository) {
  await checkPending(client, journal, asset);
  const [stored, live] = await Promise.all([client.status(asset), client.evaluate(asset)]);
  const [finding] = liveFindings(stored, live);
  if (!finding) {
    throw new NotStricter(`Nothing to challenge. The live state ${live.state[0]} is not stricter than the stored ${stored.state[0]}`);
  }
  const startedAt = new Date();
  const first = journal.events.length;
  let failure: unknown;
  try {
    await new Challenges(client, journal, maxBond).file(asset, finding);
  } catch (error) {
    failure = error;
  }
  const watcher = journal.events.slice(first);
  const event = (action: string) => watcher.find(e => e.action === action && (action === "outcome" || e.result === "ok"));
  const commit = event("commit");
  if (!commit) {
    if (failure) throw failure;
    throw new Error("Not filed: " + watcher.at(-1)?.result);
  }

  const id = BigInt(commit.id!);
  const reveal = event("reveal");
  const outcome = event("outcome");
  const [after, challenge, claimable, { windows }] = await Promise.all([
    client.status(asset), client.get(id), client.claimable(), client.challenges(),
  ]);
  const complete = !failure && challenge.phase[0] === "Accepted" && !!reveal && outcome?.tx === reveal.tx;
  const { guard, challenge: contract } = client.ids;
  const record = {
    scenario: "live-mismatch", network: "testnet", startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
    asset: asset[1], contracts: { guard, challenge: contract },
    transactions: [commit, reveal].flatMap(e => e ? [{ step: "agent " + e.action, hash: e.tx }] : []),
    watcher,
    challenges: [{ id: String(id), kind: finding.kind, bond: commit.bond, outcome: challenge.phase[0], reward: outcome?.reward,
      transactions: { commit: commit.tx, reveal: reveal?.tx, outcome: outcome?.tx } }],
    guard: { before: report(stored), live: report(live), after: report(after) },
    reactions: {},
    observations: {
      note: "The challenge contract settled this claim inside the reveal transaction. No dispute window applied and no arbiter acted. " +
        "The challenger is this project's own agent account and the reward came from the pool this project funded.",
      challenge: {
        challenger: challenge.challenger, phase: challenge.phase[0], committedAt: challenge.committed_at,
        revealedAt: challenge.revealed_at, disputer: challenge.disputer,
      },
      disputeWindowSecs: windows.dispute_window_secs, claimableAfter: claimable,
    },
    status: complete ? "complete" : "incomplete", step: outcome ? "outcome" : reveal ? "reveal" : "commit", cleanupErrors: [],
  };
  const path = `runs/live-mismatch-${startedAt.getTime()}.json`;
  mkdirSync(new URL("runs/", root), { recursive: true });
  writeFileSync(new URL(path, root), JSON.stringify(record, (_, v) => typeof v === "bigint" ? String(v) : v, 2) + "\n");
  return { path, record };
}

async function main() {
  const ids = deployment();
  const asset = namedAsset(ids, process.argv[2]);
  if (!asset) throw new SetupError(`Usage: npm --prefix agent run challenge-live -- <${assetNames.join("|")}>`);
  const journal = new Journal(new URL("../", import.meta.url));
  const client = new Client(new rpc.Server(ids.rpcUrl), ids, keys());
  const { path, record } = await challengeLive(client, journal, asset, settings().maxBond);
  console.log(path, record.status);
  for (const { step, hash } of record.transactions) console.log(step, "transaction", hash);
  if (record.status !== "complete") {
    console.error("Challenge incomplete. Run npm --prefix agent run once to resume it before the reveal deadline.");
    process.exitCode = 1;
  }
}

if (process.argv[1] === import.meta.filename) {
  main().catch(error => {
    console.error(error instanceof SetupError || error instanceof NotStricter || error instanceof PendingClaim ? error.message :
      `Challenge failed: ${error instanceof Error ? error.message : error}. See agent/state/events.jsonl for any transaction`);
    process.exitCode = 1;
  });
}
