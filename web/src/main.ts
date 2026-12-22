import "./css/base.css";
import "./css/replay.css";
import "./css/board.css";
import "./css/attack.css";
import "./css/pools.css";
import { isNavReplay } from "./data/navReplay";
import { loadLive, recordedChallenges } from "./data/live";
import { unusable } from "./data/replay";
import { mountAttack } from "./ui/attack";
import { mountBoard } from "./ui/board";
import { day, dayYear, esc } from "./ui/html";
import { renderChallenges, renderFoot, renderProtocols } from "./ui/lists";
import { answered, emptyPage, headline, later, refreshSecs } from "./ui/page";
import { renderPools } from "./ui/pools";
import { mountReplay } from "./ui/replay";
import { renderAgents, renderRun, shownRuns as shown } from "./ui/runs";

// URL: ?run=<id in ui/runs.ts> ?step=1..12 ?play=1 ?asset=tUSTRY|CETES|XLM
const query = new URLSearchParams(location.search);
const $ = (id: string) => document.getElementById(id)!;

/* Recorded runs. They come with the page and need no network. */
const hero = $("replay"), told = shown[0].replay, three = isNavReplay(told);
// With a usable three-pool run its result is the first screen, and the replay moves below "Try the attack".
if (isNavReplay(told)) {
  $("top").classList.add("three");
  document.querySelector(".thesis")!.innerHTML = `<h1><b>A price guard for lending pools that accept tokenised real-world assets.</b></h1>
    <p>Stellar testnet. Every account is ours. Both price feeds are mocks.</p>`;
  const skip = document.querySelector<HTMLAnchorElement>(".skip")!;
  skip.href = "#pools";
  skip.textContent = "Skip to the result";
  $("pools").hidden = false;
  renderPools($("pools"), told);
  $("try").after(hero);
}
const date = '<p class="rp-date"></p>', words = (tag: string, id = "") => `<${tag} class="rp-title"${id}></${tag}><p class="rp-sub"></p>`;
hero.innerHTML = `${three ? `<h2 class="sect" id="rp-title">Step by step</h2>${date}` : `${words("h2", ' id="rp-title"')}${date}`}
  <div class="runs" role="group" aria-label="Recorded runs"><span id="runs-l">Recorded runs</span>${
    shown.map(({ copy }) => `<button data-run="${copy.id}">${copy.name}</button>`).join("")}<select aria-labelledby="runs-l">${
    shown.map(({ copy }) => `<option value="${copy.id}">${copy.name}</option>`).join("")}</select></div>${three ? words("h3") : ""}
  ${unusable.map(u => `<p class="said">${esc(u.path)} could not be used: ${esc(u.reason)}</p>`).join("")}<div></div>`;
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
hero.addEventListener("click", e => {
  const button = (e.target as Element).closest<HTMLElement>("[data-run]");
  if (button) openRun(button.dataset.run!);
});
select.onchange = () => openRun(select.value);

mountAttack($("try"));

/* The guard as testnet answers it, read again every minute while somebody can see the page. */
const clock = () => Math.floor(Date.now() / 1000);
const records = recordedChallenges();
const drawBoard = mountBoard($("assets"));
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
// A link to a run, a step or the replay goes to the replay, wherever it stands.
if (three && ["run", "step", "play"].some(key => query.has(key))) hero.scrollIntoView();
renderAgents($("agents"), shown);
renderFoot($("foot"));
void refresh();
setInterval(() => refreshIfDue(false), 5000);
document.addEventListener("visibilitychange", () => refreshIfDue(true));
document.documentElement.dataset.ready = "1";
