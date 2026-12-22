import { chainEvents } from "../data/chainEvents";
import { poolKeys, type NavReplay } from "../data/navReplay";
import type { Hero, HeroStep, LoanChart } from "./hero";

// The three-pool run step by step.
export function navHero({ steps, three }: NavReplay): Hero<LoanChart> {
  const last = (names: string[]) => {
    const step = steps.findLast(s => names.includes(s.name!));
    return step && { ts: step.ts, tx: step.tx! };
  };
  const find = (name: string) => {
    const step = last([name]);
    if (!step) throw new Error("The record has no step " + name);
    return step;
  };
  const { attackPrice: high, nav, requested, collateral, pools, honest, sweep, trade } = three;
  const bought = find("attacker buys out the asks"), pledged = poolKeys.map(key => find("attacker supplies tUSTRY " + key));
  const offer = find("attacker offers tUSTRY"), traded = find("second attacker account buys");
  const feeds = [find("reporter sdexFeed"), find("reporter secondaryFeed")];
  const halt = find("reporter post_snapshot withNav"), loans = poolKeys.map(key => find("attacker requests loan " + key));
  const back = [find("cleanup sdexFeed set_sep"), find("cleanup secondaryFeed set_sep")], good = find("honest borrow withNav");
  // Clean-up sends only what is still missing, so these two can be absent. Each of the listed calls makes the guard check again.
  const maker = last(["cleanup maker posts its asks again"]);
  const change = chainEvents.find(e => e.event === "state_changed" && e.state === "Normal" && e.ts > halt.ts && steps.some(s => s.tx === e.tx));
  const normal = change ? { ts: change.ts, tx: change.tx } : last(["cleanup post_snapshot withNav", "cleanup refresh withNav", "cleanup NAV navPublisher", "cleanup NAV navPublisher2"]);

  const list: HeroStep[] = [
    { ...bought, title: `Attacker buys all ${sweep.tUSTRY} tUSTRY on offer`,
      why: `It pays our market maker the posted prices, ${sweep.tUSDC} tUSDC in all. No offer is left.` },
    { ...pledged[2], title: `${collateral} tUSTRY collateral in each pool`,
      why: `Each of the three pools holds ${pools.oneFeed.before} CETES from the lender. The first deposit:`,
      also: { tx: pledged[0].tx, label: "Collateral in the first pool" } },
    { ...traded, title: `${trade.tUSTRY} tUSTRY changes hands at ${high}`,
      why: `The attacker's first account offers it, its second buys it for ${trade.tUSDC} tUSDC. The offer:`,
      also: { tx: offer.tx, label: "The attacker's offer" } },
    { ...feeds[1], title: `Both feeds now say ${high}`,
      why: "Our script copies the average trade price of the last 5 minutes to both mock feeds. The first:",
      also: { tx: feeds[0].tx, label: "The first feed" } },
    { ...halt, title: "Guard with issuer's value halts",
      why: `The issuer's value is ${nav}, the halt limit ${three.haltPercent}%. The guard without that value stays normal:`,
      also: { tx: find("reporter post_snapshot severalFeeds").tx, label: "The guard without the issuer's value" } },
    { ...loans[1], title: `Two pools lend ${requested} CETES each`,
      why: `Both count ${collateral} tUSTRY as ${high} USD and keep ${pools.severalFeeds.after} CETES. The first loan:`,
      also: { tx: loans[0].tx, label: "The loan from the pool with one feed" } },
    { ...loans[2], title: "Third pool refuses the same loan",
      why: "Without a price from the guard, the transaction fails on chain. No CETES leave the pool." },
    ...(maker ? [{ ...maker, title: "Our market maker offers tUSTRY again", why: "The attacker had bought its last offers." }] : []),
    { ...back[1], title: `Both feeds are back at ${nav}`, why: "Our script sets them back. The first:", also: { tx: back[0].tx, label: "The first feed" } },
    ...(normal && normal.ts > back[1].ts ? [{ ...normal, title: "The guard is back to normal", why: "Both feeds match the issuer's value again, so it gives a price." }] : []),
    { ...good, title: `Honest loan of ${honest.amount} CETES`, why: "Another account of ours borrows from the third pool." },
  ].sort((a, b) => a.ts - b.ts);
  return {
    steps: list, cards: [], open: list.findIndex(s => s.tx === loans[2].tx),
    chart: {
      segments: [[bought.ts - 11, pledged[2].ts + 9], [offer.ts - 5, good.ts]],
      low: Number(nav), high: Number(high), feeds: feeds.map((feed, i) => ({ up: feed.ts, down: back[i].ts })), loans: [loans[0].ts, loans[2].ts],
    },
  };
}
