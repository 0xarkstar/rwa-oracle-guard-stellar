import { poolKeys, type NavReplay, type PoolKey } from "../data/navReplay";
import { badge, dayYear, txLink } from "./html";

const titles: Record<PoolKey, string> = { oneFeed: "One feed", severalFeeds: "Several feeds", withNav: "Feeds and issuer's value" };
const reads: Record<PoolKey, number> = { oneFeed: 1, severalFeeds: 2, withNav: 3 };
const why: Partial<Record<PoolKey, string>> = { oneFeed: "Nothing to compare with", severalFeeds: "Both feeds agree" };
// Desktop and phone name the same input at different lengths.
const inputs = [["Market feed", "Feed 1"], ["Second feed", "Feed 2"], ["Issuer's value", "Issuer"]];

// The first screen: one table, the pools as columns, cause and effect as rows. All numbers come from the record.
export function renderPools(root: HTMLElement, { three, startedAt }: NavReplay) {
  const { attackPrice, nav, requested, collateral, pools, honest, market } = three;
  const tone = (key: PoolKey) => pools[key].price === null ? "good" : "bad";
  const row = (label: string, cell: (key: PoolKey) => string, className = "") => `<div role="row" class="row"><div role="rowheader" class="lb${className}">${label}</div>${
    poolKeys.map(key => `<div role="cell" class="${tone(key)}${className}">${cell(key)}</div>`).join("")}</div>`;
  const source = (key: PoolKey) => `<ul class="src">${inputs.map(([long, short], i) => {
    const read = i < reads[key], issuer = i === 2;
    return `<li class="${!read ? "off" : issuer ? "ok" : "hi"}"><span><span class="dk">${long}</span><span class="ph">${short}</span></span>${
      read ? `<span class="num">${issuer ? nav : attackPrice}</span>` : "<span>not read</span>"}</li>`;
  }).join("")}</ul>`;
  const price = (key: PoolKey) => `<p class="got"><b class="num">${pools[key].price ?? "none"}</b>${why[key] ? `<span>${why[key]}</span>` : badge(pools[key].state!)}</p>`;
  const rest = (key: PoolKey) => {
    const { before, after, tx } = pools[key], refused = pools[key].price === null;
    return `<p class="end num"><span class="dk">${before} → </span>${after}</p><p class="endsay"><span class="ph">of ${before} CETES left</span><span class="dk">${
      refused ? "Refused, failed on chain." : `Paid out ${requested} CETES.`}</span> ${txLink(tx, `Loan request, ${titles[key]}`)}</p>`;
  };
  root.innerHTML = `<h2 class="lead" id="h-pools">Two feeds agreed on a false price. Only the issuer's value stopped the loan.</h2>
    <p class="leadsub">An attacker traded a demo US Treasury token, tUSTRY, at ${attackPrice} in a thin market. Its issuer's net asset value is <b>${nav}</b>. Both price feeds copied the trade.<br class="dk"> Three pools with the same code then got the same request for CETES, tokenised Mexican treasury bills.</p>
    <div class="mx" role="table" aria-labelledby="h-pools">
      <div role="row" class="row"><div role="columnheader" class="lb"><span class="vh">Pool</span></div>${poolKeys.map(key => `<div role="columnheader" class="hd ${tone(key)}"><h3>${titles[key]}</h3></div>`).join("")}</div>
      ${row("What the pool's oracle reads", source)}${row("Price at the loan", price, " pr")}
      <div role="row" class="row"><div role="rowheader" class="lb rq">Loan request</div><div role="cell" aria-colspan="3" class="ask">Same request to all three: ${requested} CETES for ${collateral} tUSTRY</div></div>
      ${row("CETES in the pool, before and after", rest, " ft")}</div>
    <div class="act"><a class="btn main" href="#try">Try the attack yourself</a><a class="btn" href="#replay">Step by step</a>
      <p>Afterwards we set both feeds back to ${nav}, the guard returned to normal<br class="dk"> and the third pool lent ${honest.amount} CETES to an honest borrower. ${txLink(honest.tx, "Honest loan")}</p></div>
    <p class="staged"><b>Staged by us on ${dayYear(startedAt)}.</b> All accounts are ours, both feeds are mocks. The run was inside the token's market hours. Outside market hours the guard without the issuer's value stops this price too. The guards' thin-market check did not fire. Its demo limits are low, ${market.leastVolume} USD and ${market.leastTrades} trades in 24 hours, and the market had ${market.volume} USD in ${market.trades} trades.</p>`;
}
