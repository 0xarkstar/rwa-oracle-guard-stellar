import type { February } from "../pooltest/february";
import { start, type FromWorker, type PoolFacts } from "../pooltest/messages";
import type { Outcome } from "../pooltest/scene";
import type { Main, More, Tested } from "../pooltest/tests";
import { dayHm, esc, repository } from "./html";
import { draw } from "./words";

const covered = (o: Outcome) => "lent" in o && o.lent <= o.worth * 1.001;
export const dollars = (n: number) => n >= 1e6 ? `$${(n / 1e6).toFixed(1)} million` : `$${Math.round(n).toLocaleString("en-US")}`;
export const lasting = (secs: number) => secs >= 172_800 ? `${Math.round(secs / 86_400)} days` : secs >= 5400 ? `${(secs / 3600).toFixed(1).replace(".0", "")} hours` : `${Math.round(secs / 60)} minutes`;
const times = (factor: number) => `${factor < 10 ? factor.toFixed(2) : Math.round(factor)}×`;
export type Shown = { tone: "bad" | "good" | "plain"; head: string; text: string };

// One answer of a pool in the same words everywhere.
export function outcome(o: Outcome): Shown {
  if ("refused" in o) return { tone: "good", head: "Refused", text: `${o.refused[0].toUpperCase()}${o.refused.slice(1)}.` };
  return covered(o) ? { tone: "good", head: "Loan stays covered", text: `Lends ${dollars(o.lent)} against ${dollars(o.worth)}.` }
    : { tone: "bad", head: `Lends ${dollars(o.lent)}`, text: `Against collateral worth ${dollars(o.worth)}.` };
}
// The setting behind a result, as it was read and as the test found it.
export function because({ kind, limit, once, twice, step, sources, today }: Main, open: boolean): string {
  const now = open && today ? `Today the pool takes no loan against this token: ${today}. ` : "", all = sources > 1 ? `${sources === 2 ? "Both" : `All ${sources}`} sources of the price were made false. ` : "";
  if (kind === "fixed" || !limit || !once || !twice) return `${now}The price is a constant in the pool's price contract, so a false price in a feed does not reach it.`;
  const every = step === 300 ? "" : ` A price is stored about every ${lasting(step)}, so the second came that much later.`;
  if (limit.measured === null) return `${now}${all}No limit found: 100 times the price passed in one step.${every}`;
  const size = limit.measured < 0.0005 && !limit.stored ? "The test found no step that it accepted." : limit.stored ? `Limit ${limit.stored}% a step, read from the price contract.` : `The largest step it accepted was ${(limit.measured * 100).toFixed(1).replace(".0", "")}%.`;
  if ("lent" in twice && !covered(twice)) return `${now}${all}${size} The second price equals the one before it, so it passes.${every}`;
  return `${now}${all}${size}${limit.breakers ? " A circuit breaker went on refusing after the first false price." : ""}${every}`;
}

const cell = ({ tone, head, text }: Shown, name: string) => `<td class="${tone}"><span class="who">${name}</span><b>${head}</b><span>${text}</span></td>`;
const waiting = (name: string) => `<td class="todo"><span class="who">${name}</span>Testing</td>`;
function mainRow(token: PoolFacts["tokens"][number], main: Tested<Main> | undefined, open: boolean, stopped: boolean) {
  const head = `<th scope="row"><b>${esc(token.symbol)}</b>${token.usd === null ? "" : `<span class="num">$${token.usd < 10 ? token.usd.toFixed(4) : Math.round(token.usd).toLocaleString("en-US")}</span>`}</th>`;
  if (!main) return `<tr>${head}${stopped ? '<td colspan="4" class="todo">Not tested. The test was stopped before this token.</td>' : `${waiting("Stored once")}${waiting("Stored twice")}<td class="todo"></td><td class="todo"></td>`}</tr>`;
  if ("why" in main) return `<tr>${head}<td colspan="4"><b>Not tested.</b> ${esc(main.why)}</td></tr>`;
  const { kind, once, twice, smallest } = main.value, none: Shown = { tone: "plain", head: "No effect", text: "Fixed price." };
  return `<tr>${head}${cell(once ? outcome(once) : none, "Stored once")}${cell(twice ? outcome(twice) : none, "Stored twice")}<td class="why">${esc(because(main.value, open))}</td><td class="least"><span class="who">Smallest false price that pays</span>${
    smallest ? `<b class="num">${times(smallest)}</b> <span>today's price</span>` : `<span>${kind === "fixed" ? "Does not apply" : "None up to 100×"}</span>`}</td></tr>`;
}
const short = (o: Outcome) => { const { tone, head, text } = outcome(o); return `<b class="${tone}">${head}.</b> ${text}`; };
function moreRow(symbol: string, more: Tested<More> | undefined, main: Tested<Main> | undefined, stopped: boolean) {
  const head = `<th scope="row"><b>${esc(symbol)}</b></th>`;
  if (main && "why" in main) return "";
  if (!more) return `<tr>${head}<td colspan="3" class="todo">${stopped ? "Not tested. The test was stopped." : "Testing"}</td></tr>`;
  if ("why" in more) return `<tr>${head}<td colspan="3"><b>Not tested.</b> ${esc(more.why)}</td></tr>`;
  const { steps, frozen, dead } = more.value;
  return `<tr>${head}<td><span class="who">Small steps to 100×</span>${steps ? `${steps.count} steps of ${steps.percent.toFixed(1)}%, ${lasting(steps.minutes * 60)}. ${short(steps.outcome)}` : main && main.value.kind === "fixed" ? "Not possible: the price is fixed." : main && main.value.limit?.measured === null ? "Not needed: one step is enough." : "Not tested: we found no step that it accepted."}</td>
    <td><span class="who">Price stands still while the token falls</span><ul>${frozen.map(({ fall, outcome }) => `<li>By ${fall}%: ${short(outcome)}</li>`).join("")}</ul></td>
    <td><span class="who">Feed goes silent</span>${dead === null ? "Lends on after 40 days." : `Refuses after ${lasting(dead)}.`}</td></tr>`;
}

// Blend's numbers for the state of a pool. From 2 on it gives no new loan.
const states = ["open", "open", "on ice", "on ice", "frozen", "frozen", "being set up"];
export const isOpen = ({ status }: PoolFacts) => status < 2;
export type Run = {
  pool: PoolFacts; mains: (Tested<Main> | undefined)[]; mores: (Tested<More> | undefined)[];
  // "server": the public server stopped answering in the middle.
  state: "running" | "done" | "stopped" | "server";
};
export function resultHtml({ pool, mains, mores, state }: Run, unfolded = false) {
  const open = isOpen(pool), halted = state === "stopped" || state === "server", done = mains.filter(Boolean).length;
  return `<div class="told"><h2 tabindex="-1">${esc(pool.name)} <span class="num">${pool.id.slice(0, 4)}…${pool.id.slice(-4)}</span></h2>
    <p class="today"><b>${open ? "This pool is open to new loans today." : `This pool refuses every new loan today: it is ${states[pool.status] ?? "closed"}.`}</b> ${open ? "" : "The results show what its contracts would do if it were opened again. "}Read ${dayHm(pool.time)} UTC, ledger ${pool.seq}.</p>
    ${pool.tokens.length ? "" : "<p><b>Nothing to test.</b> This pool takes no token as collateral.</p>"}
    ${state === "server" ? `<p class="stopped"><b>The public server stopped answering.</b> ${done} of ${pool.tokens.length} tokens are done. Run it again to test the rest.</p>` : state === "stopped" ? `<p class="stopped"><b>Stopped.</b> ${done} of ${pool.tokens.length} tokens are done.</p>` : ""}</div>
  ${pool.tokens.length ? `<table class="tested first"><thead><tr><th scope="col">Collateral</th><th scope="col">100× stored once</th><th scope="col">Stored twice</th><th scope="col">Setting behind it</th><th scope="col">Smallest false price that pays</th></tr></thead><tbody>${
    pool.tokens.map((token, i) => mainRow(token, mains[i], open, halted)).join("")}</tbody></table>
  <p class="means">Loans: the most the pool could lend against that one token at today's balances, counted at today's prices. Do not add the rows up. Whether anybody could push a market price that far, and at what cost, is not measured. A limit inside the feed itself is not tested. <a href="${repository}/blob/main/docs/evidence.md#testing-a-pool-in-the-browser" target="_blank" rel="noopener">How it works</a></p>
  <details class="more"${unfolded ? " open" : ""}><summary>Small steps, a price that stands still, a silent feed</summary><table class="tested"><thead><tr><th scope="col">Collateral</th><th scope="col">Small steps to 100×</th><th scope="col">Price stands still while the token falls</th><th scope="col">Feed goes silent</th></tr></thead><tbody>${
    pool.tokens.map(({ symbol }, i) => moreRow(symbol, mores[i], mains[i], halted)).join("")}</tbody></table></details>` : ""}`;
}

const horizon = (hash: string, text: string) => `<a href="https://horizon.stellar.org/transactions/${hash}" target="_blank" rel="noopener">${text}</a>`;
const amounts: Record<string, (n: number) => string> = { USDC: n => `${Math.round(n).toLocaleString("en-US")} USDC`, XLM: n => `${(n / 1e6).toFixed(1)} million XLM` };
// Both loans of one try, or "Refused" when neither came.
export function februaryHtml(february: February, txs: string[], ran: "saved" | "running" | "here" | "failed") {
  const [first, second] = february.false, refused = february.once.every(l => "refused" in l), lent = [first, second].map((l, i) => "lent" in l ? horizon(txs[i], amounts[l.symbol](l.lent)) : "refused");
  return `<h2>February's pool, the same test</h2>
    <div class="feb"><div class="${refused ? "good" : "bad"}"><h3>False price stored once</h3><p class="end">${refused ? "Refused" : "Lent"}</p><p>00:15 UTC. ${refused ? "The jump is over the pool's limit of 10%." : ""}</p></div>
    <div class="bad"><h3>Stored again, five minutes later</h3><p class="end">Lent</p><p>${lent.join(" and ")}. The second price equals the first, so the limit lets it pass.</p></div>
    <div class="how"><p>YieldBlox, 22 February 2026: the code and ledger entries of that night. ${ran === "here" ? "<b>Run in your browser just now.</b>" : ran === "failed" ? "<b>The public server did not answer. These are the saved results.</b>" : `Saved results.`} <a href="${repository}/blob/main/docs/evidence.md#what-we-set-ourselves-for-february" target="_blank" rel="noopener">What we set ourselves</a>. Validators later locked about 48 million of the XLM.</p>
      <button class="btn" type="button" data-act="february"${ran === "running" ? ' aria-disabled="true"' : ""}>${ran === "running" ? "Running" : ran === "saved" ? "Run February here" : "Run February again"}</button></div></div>`;
}

const slow = 20;
type Wrong = (input: string) => string | null;
// The first screen: a field for a pool's address, and February's result until the visitor's own takes its place.
export function mountPoolTest(root: HTMLElement, saved: February, txs: string[], wrongAddress: Wrong, changed: (run: Run | null) => void) {
  root.innerHTML = `<h1 class="lead" id="h-test">Your pool has a price limit. So did the one that lost $10 million.</h1>
    <p class="claim">Paste a pool address. We run its own contracts in your browser and feed them February's false price: once, then again five minutes later.</p>
    <form class="field" novalidate><label for="pool">Pool address on Stellar mainnet, Blend v2 or Precept</label>
      <div><input id="pool" class="num" name="pool" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="80" placeholder="C…" aria-describedby="pool-says"><button class="btn main" type="submit">Test this pool</button></div>
      <p id="pool-says" role="status">Reads public data. Nothing is signed or sent.</p></form>
    <div id="pool-result"></div><div id="february"></div>
    <p class="mine"><b>RWA Oracle Guard checks a token's market price against its published value, not its own last price.</b> It is a price contract for your next pool: a running Blend pool cannot change its own. <a href="#compare">Results</a></p>`;
  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const input = $<HTMLInputElement>("#pool"), says = $("#pool-says"), button = $(".field .btn"), result = $("#pool-result"), february = $("#february");
  let run: Run | null = null, stop: (() => void) | null = null, began = 0, timer = 0, note = "", bad = false;

  const say = (text: string, wrong = false) => {
    [note, bad] = [text, wrong];
    says.textContent = text;
    says.classList.toggle("wrong", wrong);
    input.toggleAttribute("aria-invalid", wrong);
  };
  function show() {
    button.textContent = stop ? "Stop" : run && input.value.trim() === run.pool.id ? "Run it again" : "Test this pool";
    input.readOnly = !!stop;
    const unfolded = result.querySelector("details")?.open;
    draw(result, run ? resultHtml(run, unfolded) : "", "summary");
    changed(run);
  }
  function progress() {
    const secs = Math.round((performance.now() - began) / 1000), step = !run ? "Reading the pool from the ledger" : run.mains.filter(Boolean).length < run.pool.tokens.length ? `Token ${run.mains.filter(Boolean).length + 1} of ${run.pool.tokens.length}` : "Small steps, a price that stands still and a silent feed";
    // Read aloud when the step changes, not every second.
    says.textContent = step;
    says.dataset.secs = `${secs} s`;
    if (secs >= slow && !run) says.textContent = "This is taking long. You can wait or stop.";
  }
  function end(text: string, wrong = false) {
    stop = null;
    clearInterval(timer);
    delete says.dataset.secs;
    say(text, wrong);
    show();
  }
  function hear(message: FromWorker) {
    if (message.type === "pool") run = { pool: message.pool, mains: [], mores: [], state: "running" };
    else if (message.type === "main" && run) run.mains[message.i] = message.main;
    else if (message.type === "more" && run) run.mores[message.i] = message.more;
    else if (message.type === "done") {
      if (run) run.state = "done";
      return end(`Done in ${Math.round((performance.now() - began) / 1000)} seconds.`);
    } else if (message.type === "failed") {
      if (run) run.state = message.why === "server" ? "server" : "stopped";
      return end(message.why === "server" ? "The public server did not answer. Run the test again in a minute." : message.text, true);
    }
    progress();
    show();
  }
  $("form").addEventListener("submit", e => {
    e.preventDefault();
    if (stop) {
      stop();
      if (run) run.state = "stopped";
      return end(run ? "Stopped. What was tested stays below." : "Stopped before there was a result.");
    }
    const id = input.value.trim(), wrong = wrongAddress(id);
    if (wrong) {
      say(wrong, true);
      return input.focus();
    }
    [run, began] = [null, performance.now()];
    say("");
    stop = start({ test: "pool", id }, hear);
    timer = window.setInterval(progress, 1000);
    progress();
    show();
  });
  input.addEventListener("input", () => { if (bad || note) say("Reads public data. Nothing is signed or sent."); show(); });

  let night = saved, ran: Parameters<typeof februaryHtml>[2] = "saved";
  const showFebruary = () => draw(february, februaryHtml(night, txs, ran), ".btn");
  february.addEventListener("click", e => {
    if (!(e.target as Element).closest("[data-act]") || ran === "running") return;
    ran = "running";
    showFebruary();
    start({ test: "february" }, message => {
      if (message.type === "february") [night, ran] = [message.february, "here"];
      if (message.type === "failed") [night, ran] = [saved, "failed"];
      showFebruary();
    });
  });
  show();
  showFebruary();
}
