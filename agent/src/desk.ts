import type { Client } from "./client.js";
import { USTRY } from "./mirror.js";
import type { Journal } from "./state.js";
import type { Asset } from "./wire.js";

const intervalMs = 300_000;

// Keeps the clock of the collateral_price contract running, also while all is well. Anyone may do this.
// Returns false when the call failed. The next pass then tries again.
export async function observe(client: Client, journal: Journal) {
  const target = client.ids.collateralPrice;
  if (!target) return true;
  if (journal.events.some(e => e.action === "observe" && e.id === target.contract && e.result === "ok" &&
    Date.now() - Date.parse(e.ts) < intervalMs)) return true;
  const asset: Asset = ["Stellar", target.asset];
  try {
    await journal.send({ role: "keeper", action: "observe", asset, id: target.contract },
      () => client.observe(target.contract, asset));
    return true;
  } catch {
    return false;
  }
}

// Has the desk copy the mirrored prices into its feeds, once whenever these have changed. Anyone may do this.
// Compares the prices on chain, because a mirror write can land after the keeper stopped waiting for it.
// Returns false when the call failed. The next pass then tries again.
export async function sync(client: Client, journal: Journal) {
  const { desk, mirror } = client.ids;
  if (!desk || !mirror) return true;
  const context = { role: "keeper" as const, id: desk };
  let observed;
  try {
    const prices = await Promise.all([mirror.market, mirror.publishedValue].map(id => client.feed_price(id, USTRY)));
    if (!prices.every(p => p)) return true;
    observed = prices.map(p => `${p!.price} at ${p!.timestamp}`).join(", ");
  } catch {
    journal.log({ ...context, action: "check_sync" }, "error");
    return false;
  }
  if (journal.events.filter(e => e.action === "sync" && e.id === desk && e.result === "ok").at(-1)?.observed === observed) return true;
  try {
    await journal.send({ ...context, action: "sync", observed }, () => client.sync(desk));
    return true;
  } catch {
    return false;
  }
}
