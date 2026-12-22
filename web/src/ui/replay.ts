import type { Step } from "../data/replay";
import { draw, scale, type Picture } from "./chart";
import { face, stepIndex, type Card, type Hero } from "./hero";
import { badge, esc, hms, proof, put, txLink } from "./html";
import { loanPicture } from "./loanChart";

const stepMs = 2050; // 12 steps take about 23 s from Play to the reward.
const still = matchMedia("(prefers-reduced-motion: reduce)");

function outcome(card: Card, ts: number) {
  const now = face(card, ts);
  const rows = Object.entries(now.rows).map(([name, { text, tx, done }]) =>
    `<div><dt>${name}</dt><dd${done ? "" : ' class="todo"'}>${tx ? proof(text, tx) : text}</dd></div>`).join("");
  return {
    className: `box out ${now.className}`,
    html: `${now.state ? badge(now.state) : ""}<h3>${card.title} <small>${card.note}${now.reads ? ` <b class="num">${now.reads}</b>` : ""}</small></h3>
      <p class="flow num">${now.flow}${now.unit && ` <small>${now.unit}</small>`}</p>
      <p class="says">${esc(now.says)}</p><dl>${rows}</dl>`,
  };
}

// The real width of a chart label. It counts only once the page's font is there.
const pen = document.createElement("canvas").getContext("2d");
function measure(label: string) {
  if (!pen) return label.length * 8;
  pen.font = '700 13px Archivo, sans-serif';
  return pen.measureText(label).width;
}

// Mounts the stepped replay once. Steps only change text, classes and the chart, so the focus never moves.
export function mountReplay(root: HTMLElement, { steps, chart, cards, open }: Hero, all: Step[], { step, autoplay }: { step?: string | null; autoplay?: boolean }) {
  const told = new Set(steps.flatMap(s => [s.tx, s.also?.tx])), rest = all.filter(s => s.tx === null || !told.has(s.tx));
  root.className = cards.length ? "rp" : "rp solo";
  root.innerHTML = `
    <div class="box chartbox"><div class="cap" aria-live="polite"><time class="num"></time><p></p></div><div class="plot"></div></div>
    ${cards.length ? `<div class="outs">${cards.map(() => '<article class="box out"></article>').join("")}</div>` : ""}
    <div class="side">
      <div class="ctl"><button class="prev">Back</button><button class="play"></button><button class="next">Next</button><span></span></div>
      <div class="list"><div class="bar"><i></i></div>
        <ol class="steps">${steps.map((s, i) => `<li><button class="go" data-i="${i}"><time class="num">${hms(s.ts)}</time><span><span class="vh">Step ${i + 1}</span></span></button></li>`).join("")}</ol></div>
    </div>
    <details class="rest"><summary>The other ${rest.length} steps of this run</summary><ol>${rest.map(s =>
      `<li><time class="num">${hms(s.ts)}</time><span>${esc(s.title)}</span>${txLink(s.tx ?? "", s.title)}</li>`).join("")}</ol></details>`;
  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const plot = $(".plot"), play = $(".play"), outs = [...root.querySelectorAll<HTMLElement>(".out")];
  const items = [...root.querySelectorAll<HTMLElement>(".steps li")];
  const last = steps.length - 1;
  let i = 0, timer = 0, frame = 0, cut = 0, geo: Picture | undefined;

  const paint = () => { if (geo) plot.innerHTML = geo.draw(steps[i].ts, cut); };
  function picture(w: number, h: number): Picture {
    if ("loans" in chart) return loanPicture(chart, w, h, measure);
    const s = scale(chart, w, h);
    return { x: s.x, draw: (ts, edge) => draw(s, chart, ts, edge, measure) };
  }
  function resize() {
    // A hidden or collapsed plot has no size to draw into.
    if (plot.clientWidth < 200) return;
    cancelAnimationFrame(frame);
    geo = picture(plot.clientWidth, plot.clientHeight);
    cut = geo.x(steps[i].ts);
    paint();
  }
  function advance() {
    cancelAnimationFrame(frame);
    if (!geo) return;
    const from = cut, to = geo.x(steps[i].ts), started = performance.now();
    if (to <= from || still.matches) { cut = to; return paint(); }
    const tick = (now: number) => {
      const k = Math.min(1, Math.max(0, (now - started) / 600));
      cut = from + (to - from) * k;
      paint();
      if (k < 1) frame = requestAnimationFrame(tick);
    };
    tick(started);
  }
  function show(n: number) {
    i = Math.max(0, Math.min(last, n));
    const s = steps[i];
    $(".cap time").textContent = `${hms(s.ts)} UTC`;
    $(".cap p").innerHTML = `${esc(s.title)}<span>${esc(s.why)}${s.also ? ` ${txLink(s.also.tx, s.also.label)}` : ""}</span>`;
    $(".ctl span").textContent = `Step ${i + 1} of ${steps.length}`;
    $(".bar i").style.width = `${((i + 1) / steps.length) * 100}%`;
    $(".prev").setAttribute("aria-disabled", String(i === 0));
    $(".next").setAttribute("aria-disabled", String(i === last));
    items.forEach((li, k) => {
      li.className = k < i ? "done" : k === i ? "now" : "";
      const button = li.querySelector<HTMLElement>(".go")!, title = button.querySelector("span")!;
      if (k === i) button.setAttribute("aria-current", "step"); else button.removeAttribute("aria-current");
      // A step that has not happened yet shows its time only.
      const told = k <= i;
      if (told === (li.dataset.told === "1")) return;
      li.dataset.told = told ? "1" : "";
      if (told) {
        title.textContent = steps[k].title;
        li.insertAdjacentHTML("beforeend", txLink(steps[k].tx, steps[k].title));
      } else {
        title.innerHTML = `<span class="vh">Step ${k + 1}</span>`;
        li.querySelector(".tx")?.remove();
      }
    });
    outs.forEach((el, k) => {
      const { className, html } = outcome(cards[k], s.ts);
      el.className = className;
      put(el, html);
    });
    advance();
  }
  function setPlaying(on: boolean) {
    clearTimeout(timer);
    timer = 0;
    if (on) {
      const next = () => {
        if (i >= last) return setPlaying(false);
        show(i + 1);
        timer = window.setTimeout(next, stepMs);
      };
      timer = window.setTimeout(next, stepMs);
    }
    play.textContent = on ? "Pause" : i === last ? "Replay" : "Play";
  }
  const jump = (n: number) => { show(n); setPlaying(false); };
  $(".prev").onclick = () => jump(i - 1);
  $(".next").onclick = () => jump(i + 1);
  play.onclick = () => {
    if (timer) return setPlaying(false);
    if (i === last) show(0);
    setPlaying(true);
  };
  $(".steps").onclick = e => {
    const button = (e.target as Element).closest<HTMLElement>("[data-i]");
    if (button) jump(Number(button.dataset.i));
  };

  show(autoplay ? 0 : step ? stepIndex(step, steps.length) : open ?? last);
  setPlaying(Boolean(autoplay));
  const observer = new ResizeObserver(resize);
  observer.observe(plot);
  void document.fonts.ready.then(paint);
  return () => { observer.disconnect(); clearTimeout(timer); cancelAnimationFrame(frame); };
}
