import "./css/base.css";
import "./css/replay.css";
import "./css/board.css";
import "./css/attack.css";
import { loadLive, recordedChallenges } from "./data/live";
import { unusable } from "./data/replay";
import { mountAttack } from "./ui/attack";
import { mountBoard } from "./ui/board";
import { day, dayYear, esc } from "./ui/html";
import { renderChallenges, renderFoot, renderProtocols } from "./ui/lists";
import { answered, emptyPage, headline, later, refreshSecs } from "./ui/page";
import { mountReplay } from "./ui/replay";
import { renderAgents, renderRun, shownRuns as shown } from "./ui/runs";

// URL: ?run=<id in ui/runs.ts> ?step=1..12 ?play=1 ?asset=tUSTRY|CETES|XLM
const query = new URLSearchParams(location.search);
const $ = (id: string) => document.getElementById(id)!;

/* Recorded runs. They come with the page and need no network. */
const hero = $("replay");
hero.innerHTML = `<h2 class="rp-title" id="rp-title"></h2><p class="rp-sub"></p><p class="rp-date"></p>
  <div class="runs" role="group" aria-label="Recorded runs"><span id="runs-l">Recorded runs</span>${
    shown.map(({ copy }) => `<button data-run="${copy.id}">${copy.name}</button>`).join("")}<select aria-labelledby="runs-l">${
    shown.map(({ copy }) => `<option value="${copy.id}">${copy.name}</option>`).join("")}</select></div>
  ${unusable.map(u => `<p class="said">${esc(u.path)} could not be used: ${esc(u.reason)}</p>`).join("")}<div></div>`;
const stage = hero.lastElementChild as HTMLElement, select = hero.querySelector("select")!;
let leave: (() => void) | undefined;

function openRun(id: string | null, options: { step?: string | null; autoplay?: boolean } = {}) {
  const { copy, replay, hero: full } = shown.find(r => r.copy.id === id) ?? shown[0];
  leave?.();
  leave = undefined;
  hero.querySelector(".rp-title")!.textContent = copy.title;
  hero.querySelector(".rp-date")!.innerHTML = `<span>${dayYear(replay.startedAt)}, recorded run</span><span>Recorded ${day(replay.startedAt)}</span>`;
  hero.querySelector(".rp-sub")!.textContent = copy.sub;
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
renderAgents($("agents"), shown);
renderFoot($("foot"));
void refresh();
setInterval(() => refreshIfDue(false), 5000);
document.addEventListener("visibilitychange", () => refreshIfDue(true));
document.documentElement.dataset.ready = "1";
