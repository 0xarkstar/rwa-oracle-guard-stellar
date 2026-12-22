import { problem, sources } from "../../shared/ustry.js";
import type { Client } from "./client.js";
import { readMainnet } from "./mainnet.js";
import type { Journal } from "./state.js";
import type { Asset } from "./wire.js";

export const USTRY: Asset = ["Other", "USTRY"];
const minMoveBps = 1n;
// Both sources normally advance in steps of 300 seconds.
const minStepSecs = 300n;

const distance = (a: bigint, b: bigint) => a > b ? a - b : b - a;

// Copies the mainnet market price and published value of USTRY to two contracts/mirror feeds on
// testnet, with the timestamps of their sources. The market maker is the feeds' only writer.
// Returns false when a feed could not be kept. A failure never reaches the watcher's pass.
export async function mirror(client: Client, journal: Journal, read = readMainnet) {
  const feeds = client.ids.mirror;
  if (!feeds) return true;
  let ok = true;
  const reads = { market: read("market"), publishedValue: read("publishedValue") };
  // A failed read is reported below, when its feed has its turn.
  await Promise.allSettled(Object.values(reads));
  for (const key of ["market", "publishedValue"] as const) {
    const context = { role: "reporter" as const, asset: USTRY };
    try {
      const [source, current] = await Promise.all([reads[key], client.feed_price(feeds[key], USTRY)]);
      const observed = `${source.price} at ${source.timestamp}`;
      // The guard compares a feed's timestamp with the testnet ledger, so this does too.
      const now = BigInt((await client.server.getLatestLedger()).closeTime);
      // Another server can be behind the one that answered last time. The contract refuses that too.
      const refusal = problem(sources[key], source, now) ??
        (current && source.timestamp < current.timestamp ? "older" : undefined);
      if (refusal) {
        ok = false;
        journal.log({ ...context, action: "mirror_" + key, observed }, refusal);
        continue;
      }
      if (current &&
        distance(source.price, current.price) * 10_000n < current.price * minMoveBps &&
        source.timestamp - current.timestamp < minStepSecs) continue;
      await journal.send({ ...context, action: "mirror_" + key, observed },
        () => client.set_mirror(feeds[key], source));
    } catch {
      ok = false;
      journal.log({ ...context, action: "check_mirror_" + key }, "error");
    }
  }
  return ok;
}
