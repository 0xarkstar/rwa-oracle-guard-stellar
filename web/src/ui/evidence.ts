import { lost, pools, type Recorded, type Try } from "../data/desk";
import { poolKeys, type NavReplay } from "../data/navReplay";
import { borrowed } from "../data/loan";
import { dayYear, txLink } from "./html";
import { names } from "./tries";
import { typedPrice, whole } from "./words";

function tried({ hash, outcome: o }: Try) {
  const fall = o.story === "fall", losers = pools.filter(pool => lost(o, pool)), paid = pools.filter(pool => o.pools[pool].paid);
  const others = pools.length - paid.length;
  return `<li><b>${fall ? "Real fall to" : "False high price,"} ${typedPrice(o.attackPrice)}</b><span>${losers.map(pool =>
    `<span class="lent">${names[pool]}: lent ${whole(o.pools[pool].paid)} dUSD</span> against dUSTRY ${fall ? "now " : ""}worth ${whole(o.worth)}. `).join("")}${
    others ? `<span class="kept">${others === 2 ? "The other two" : others} refused.</span> ` : ""}An honest loan of ${whole(o.honestLoan.asked)} ${
    o.honestLoan.paid ? "was still paid" : "had to wait"}. ${txLink(hash, fall ? "The recorded fall" : "The recorded false price")}</span></li>`;
}

// The older run with other tokens, told in one line. Its steps are below.
function earlier({ three, startedAt }: NavReplay) {
  const { attackPrice, nav, requested, pools: ran } = three, lent = poolKeys.filter(key => ran[key].price !== null).length;
  return `<li><b>Earlier, ${dayYear(startedAt)}</b><span>With other demo tokens and an earlier rule, two feeds said ${attackPrice} for a token worth ${nav}. ${
    lent} of ${poolKeys.length} pools lent ${requested} CETES on it, the one that also read the published value refused. <a href="#replay">Step by step</a></span></li>`;
}

// What was recorded on testnet, as a short band of sentences, so that nobody takes it for the table above it.
export function renderEvidence(root: HTMLElement, recorded: Recorded | null, before: NavReplay | null) {
  root.innerHTML = `<details class="part"><summary><h2 class="sect" id="h-evidence">Recorded on testnet${recorded ? `, ${dayYear(recorded.startedAt)}` : ""}</h2> <span>Real transactions, with links.</span></summary>
    ${recorded ? `<p class="txt">Real transactions on the three pools above. Each try is one transaction, and its loans were paid back in it.</p>` : ""}
    <ul class="ran">${recorded ? recorded.tries.map(tried).join("") : ""}${recorded?.loan
      ? `<li><b>An honest loan</b><span>${whole(borrowed)} dUSD ${txLink(recorded.loan.taken, "The recorded loan")} from the comparing pool, then paid back. ${txLink(recorded.loan.repaid, "Its repayment")}</span></li>` : ""}${before ? earlier(before) : ""}</ul>
    <div class="staged2"><span>Staged by us: our accounts, our pools, copied prices.</span><details><summary>What these runs do not show</summary><p>We chose the false price and wrote it into both market feeds, so the runs do not show two feeds that differ. The fall lasted for one transaction, so they do not show the wait after a real one either. Nobody outside this project took part.</p></details></div></details>`;
}
