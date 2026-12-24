import "./css/base.css";
import "./css/replay.css";
import "./css/board.css";
import "./css/attack.css";
import "./css/pools.css";
import "./css/desk.css";
import "./css/pooltest.css";
import { desk, loadDesk, recordedRuns, recordedTry, survivedBoth, type Board } from "./data/desk";
import { isNavReplay } from "./data/navReplay";
import { loadLive, recordedChallenges } from "./data/live";
import { unusable } from "./data/replay";
import { runs } from "./data/runs";
import { loadUstry, type MainnetUstry } from "./data/ustry";
import { wrongAddress } from "./pooltest/pool";
import results from "./pooltest/saved/results.json";
import { mountAttack } from "./ui/attack";
import { mountBoard } from "./ui/board";
import { mountBorrow } from "./ui/borrow";
import { mountCompare } from "./ui/compare";
import { renderDeskGuard } from "./ui/deskGuard";
import { renderEvidence } from "./ui/evidence";
import { day, dayYear, esc } from "./ui/html";
import { renderChallenges, renderFoot, renderProtocols } from "./ui/lists";
import { answered, emptyPage, headline, later, refreshSecs } from "./ui/page";
import { mountPoolTest } from "./ui/poolTest";
import { mountPrices } from "./ui/prices";
import { mountReplay } from "./ui/replay";
import { renderAgents, renderRun, shownRuns as shown } from "./ui/runs";

// URL: ?run=<id in ui/runs.ts> ?step=1..12 ?play=1 ?asset=tUSTRY|CETES|XLM
const query = new URLSearchParams(location.search);
const $ = (id: string) => document.getElementById(id)!;

/* The test of a visitor's pool, and the same prices on ours beside it. */
mountPoolTest($("test"), results.february, results.loans, wrongAddress, mountCompare($("compare"), results.ours));

/* Recorded runs. They come with the page and need no network. */
const hero = $("replay"), told = shown[0].replay, three = isNavReplay(told), deskRuns = recordedRuns(runs, desk?.desk);
if (three) $("top").classList.add("three");
// The results of the desk's runs and of a usable three-pool run are told in a short band above the replay.
if (isNavReplay(told) || deskRuns) {
  $("evidence").hidden = false;
  renderEvidence($("evidence"), deskRuns, isNavReplay(told) ? told : null);
} else document.querySelector<HTMLAnchorElement>('nav [href="#evidence"]')!.href = "#replay";
const date = '<p class="rp-date"></p>', words = (tag: string, id = "") => `<${tag} class="rp-title"${id}></${tag}><p class="rp-sub"></p>`;
const terms = '<p class="terms">tUSTRY: demo US Treasury token. CETES: tokenised Mexican treasury bills (sandbox). NAV: issuer\'s value per token.</p>';
hero.innerHTML = `${three ? `<h2 class="sect" id="rp-title">Earlier runs, step by step</h2>${date}` : `${words("h2", ' id="rp-title"')}${date}`}
  <div class="runs" role="group" aria-label="Recorded runs"><span id="runs-l">Recorded runs</span>${
    shown.map(({ copy }) => `<button data-run="${copy.id}">${copy.name}</button>`).join("")}<select aria-labelledby="runs-l">${
    shown.map(({ copy }) => `<option value="${copy.id}">${copy.name}</option>`).join("")}</select></div>${three ? words("h3") : ""}
  ${terms}${unusable.map(u => `<p class="said">${esc(u.path)} could not be used: ${esc(u.reason)}</p>`).join("")}<div></div>`;
// The steps of the earlier runs are folded away below the short band until somebody asks for them.
const fold = document.createElement("button");
function unfold(open: boolean) {
  hero.classList.toggle("folded", !open);
  fold.setAttribute("aria-expanded", String(open));
  fold.textContent = open ? "Hide the recorded steps" : "Show the recorded steps";
}
const stage = hero.lastElementChild as HTMLElement, select = hero.querySelector("select")!;
let leave: (() => void) | undefined;

function openRun(id: string | null, options: { step?: string | null; autoplay?: boolean } = {}) {
  const { copy, replay, hero: full } = shown.find(r => r.copy.id === id) ?? shown[0];
  leave?.();
  leave = undefined;
  const heading = hero.querySelector<HTMLElement>(".rp-title")!, sub = hero.querySelector<HTMLElement>(".rp-sub")!;
  heading.textContent = copy.title;
  sub.textContent = copy.sub;
  heading.hidden = sub.hidden = !copy.title;
  hero.querySelector(".rp-date")!.innerHTML = `<span>${dayYear(replay.startedAt)}, recorded run</span><span>Recorded ${day(replay.startedAt)}</span>`;
  hero.querySelectorAll<HTMLElement>("[data-run]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.run === copy.id)));
  select.value = copy.id;
  if (full) leave = mountReplay(stage, full, replay.steps, options);
  else renderRun(stage, copy, replay);
}
if (three) {
  fold.type = "button";
  fold.className = "btn fold";
  hero.querySelector(".sect")!.after(fold);
  unfold(["run", "step", "play"].some(key => query.has(key)));
  fold.onclick = () => unfold(hero.classList.contains("folded"));
  document.querySelectorAll('[href="#replay"]').forEach(link => link.addEventListener("click", () => unfold(true)));
}
hero.addEventListener("click", e => {
  const button = (e.target as Element).closest<HTMLElement>("[data-run]");
  if (button) openRun(button.dataset.run!);
});
select.onchange = () => openRun(select.value);

/* The desk and the two mainnet prices behind it, read again every minute like the guard below. */
const recorded = recordedTry(runs, desk?.desk);
let ustry: MainnetUstry | null = null, held: Board | null = null, heldAt = 0, reading: Promise<void> | undefined;
const drawBorrow = mountBorrow($("borrow"), desk, recorded, () => readDesk());
const drawAttack = mountAttack($("attack"), desk, deskRuns?.tries ?? [], survivedBoth(runs, desk?.desk), () => void readDesk());
const drawPrices = mountPrices($("prices"), desk, () => void readPrices());
drawPrices(ustry, held);
// One read at a time. Who asks during one waits for the next, because the first can be from before the last transaction.
async function readDesk() {
  if (!desk) return;
  await reading;
  await (reading = (async () => {
    const answer = await loadDesk(desk);
    if (answer.ok) [held, heldAt] = [answer.value, performance.now()];
    // One lost answer changes nothing. After the second the old values no longer count as current.
    else if (performance.now() - heldAt > 90_000) held = null;
    drawBorrow(held, !answer.ok);
    drawAttack(held, !answer.ok);
    drawPrices(ustry, held);
    renderDeskGuard($("assets").querySelector(".deskguard")!, desk, held, !answer.ok);
  })());
}
async function readPrices() {
  ustry = await loadUstry();
  drawPrices(ustry, held);
}

/* The guard as testnet answers it, read again every minute while somebody can see the page. */
const clock = () => Math.floor(Date.now() / 1000);
const records = recordedChallenges();
const drawBoard = mountBoard($("assets"));
renderDeskGuard($("assets").querySelector(".deskguard")!, desk, null, false);
let page = emptyPage(clock()), asset = query.get("asset") ?? "tUSTRY", attempted = 0;

function draw() {
  drawBoard(page, asset);
  renderChallenges($("challenges"), page, records);
  renderProtocols($("protocols"), page);
  const feed = $("feed"), [kind, text] = headline(page);
  feed.className = `feed ${kind}`;
  if (feed.textContent !== text) feed.textContent = text;
}
async function refresh() {
  attempted = clock();
  void readDesk();
  void readPrices();
  page = later(page, attempted, true);
  draw();
  page = answered(page, await loadLive(), clock());
  draw();
}
function refreshIfDue(redraw: boolean) {
  if (document.hidden) return;
  if (clock() - attempted >= refreshSecs && !page.reading) return void refresh();
  // Values that are overdue stop counting as current even while a slow read is still under way.
  if (!redraw && !page.reading) return;
  page = later(page, clock(), page.reading);
  draw();
}

$("assets").addEventListener("click", e => {
  const target = e.target as Element;
  if (target.closest("[data-retry]")) {
    if (!page.reading) void refresh();
    return;
  }
  const button = target.closest<HTMLElement>("[data-asset]");
  if (!button) return;
  asset = button.dataset.asset!;
  drawBoard(page, asset);
  const detail = $("detail");
  if (!button.closest("#detail") && detail.getBoundingClientRect().top > innerHeight - 160) {
    detail.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
});

openRun(query.get("run"), { step: query.get("step"), autoplay: query.get("play") === "1" });
// A link to a run, a step or the replay goes to the replay, which is not the first screen.
if (["run", "step", "play"].some(key => query.has(key))) hero.scrollIntoView();
// Some parts are closed until somebody opens one or follows a link to it.
const reveal = (id: string) => {
  const target = document.getElementById(id), part = target?.closest("details") ?? target?.querySelector<HTMLDetailsElement>(":scope > details.part");
  if (part) part.open = true;
};
const follow = () => {
  if (location.hash) reveal(location.hash.slice(1));
  if (location.hash === "#replay" && three) unfold(true);
};
document.addEventListener("click", e => {
  const link = (e.target as Element).closest('a[href^="#"]');
  if (link) reveal(link.getAttribute("href")!.slice(1));
});
if (query.has("asset")) reveal("assets");
follow();
addEventListener("hashchange", follow);
renderAgents($("agents"), shown);
renderFoot($("foot"));
void refresh();
setInterval(() => refreshIfDue(false), 5000);
document.addEventListener("visibilitychange", () => refreshIfDue(true));
document.documentElement.dataset.ready = "1";
