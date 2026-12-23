import { bucketSecs, isOld, span } from "../data/format";
import type { Board, BoardAsset, GuardState, Round } from "../data/live";
import { badge, day, dayHm, esc, glyph, hm, money, pct, price, put } from "./html";
import type { Page } from "./page";
import { say } from "./reasons";

const info: Record<string, { kind: string; sources: string; open?: string; late?: string }> = {
  tUSTRY: { kind: "Demo US Treasury fund, issued by us", sources: "Market feed and a second feed, both demo", open: "Open mock feeds: anybody can write this price." },
  CETES: { kind: "Mexican treasury bills, Etherfuse sandbox token", sources: "RedStone", late: "Our own publisher updates the value later than RedStone updates the price." },
  XLM: { kind: "Stellar's own coin", sources: "Reflector and RedStone" },
};
const rank: Record<GuardState, number> = { Halt: 0, Caution: 1, Normal: 2 };
const color: Record<GuardState, string> = { Normal: "var(--normal)", Caution: "var(--caution)", Halt: "var(--halt)" };
const states: GuardState[] = ["Normal", "Caution", "Halt"];
const slotCount = 64;
const f = (n: number) => n.toFixed(1);

// The five-minute slots up to the last round. A slot without a round stays empty.
function slots(a: BoardAsset): (Round | null)[] {
  const rounds = new Map(a.rounds.map(r => [r.ts, r]));
  return Array.from({ length: slotCount }, (_, i) => rounds.get(a.roundTs - (slotCount - 1 - i) * bucketSecs) ?? null);
}
const firstSlot = (a: BoardAsset) => a.roundTs - (slotCount - 1) * bucketSecs;

// Height carries the state as well as colour, and the counts under it carry the shapes.
function tape(a: BoardAsset) {
  const list = slots(a), height: Record<GuardState, number> = { Normal: 7, Caution: 13, Halt: 20 };
  const bars = list.map((r, i) => r
    ? `<rect x="${i * 5 + 0.5}" y="${20 - height[r.state]}" width="4" height="${height[r.state]}" fill="${color[r.state]}"/>`
    : `<rect x="${i * 5 + 1.5}" y="18.5" width="2" height="1.5" fill="var(--rule-2)"/>`).join("");
  const counts = states.map(s => ({ s, n: list.filter(r => r?.state === s).length }));
  const words = counts.map(({ s, n }) => `${n} ${s.toLowerCase()}`).join(", ");
  return `<div class="tape"><svg viewBox="0 0 320 20" height="22" preserveAspectRatio="none" role="img" aria-label="Rounds from ${dayHm(firstSlot(a))} to ${dayHm(a.roundTs)} UTC: ${words}">${bars}</svg>
    <p><span class="num">${hm(firstSlot(a))}</span><span class="counts">${counts.map(({ s, n }) =>
      `<span style="color:${color[s]}">${glyph(s)}${n}<span class="word"> ${s.toLowerCase()}</span></span>`).join("")}</span><span class="num">${hm(a.roundTs)}</span></p></div>`;
}

const distance = (r: { median: string | null; nav: string | null }) =>
  r.median === null || r.nav === null ? null : Number(r.median) / Number(r.nav) - 1;

// A fixed scale around the NAV, so the band never collapses. A value off the scale becomes an arrow with its number.
function gauge(a: BoardAsset, old: boolean) {
  if (!a.bandBps || a.nav === null) return `<p class="small">No NAV to compare with. The guard compares its price sources with each other.</p>`;
  const when = old ? "At the last round: " : "";
  const d = distance(a);
  if (d === null) return `<p class="small">${when}no fresh source to compare with the NAV <span class="num">${price(a.nav)}</span>.</p>`;
  const limit = a.bandBps.caution / 1e4, x = (v: number) => 160 + (v / (limit * 2.4)) * 150;
  const side = Math.sign(d), far = Math.abs(d) > limit * 2.2, out = Math.abs(d) > limit;
  const mark = far ? `<path d="M${side > 0 ? 307 : 13} 6l${side * 12} 7-${side * 12} 7Z" fill="var(--halt)"/>`
    : `<path d="M${f(x(d))} 14l-6-11h12Z" fill="${out ? "var(--halt)" : "var(--ink)"}"/>`;
  return `<div class="gauge"><svg viewBox="0 0 320 24" height="24" aria-hidden="true"><path d="M8 13H312" stroke="var(--rule-2)" stroke-width="1.5"/><rect x="${f(x(-limit))}" y="7" width="${f(x(limit) - x(-limit))}" height="12" fill="var(--normal-bg)" stroke="var(--normal)" stroke-width="1.5"/><path d="M160 3V23" stroke="var(--ink)" stroke-width="2"/>${mark}</svg>
    <p class="small">${when}${old ? "median" : "Median"} <b class="num"${out ? ' style="color:var(--halt)"' : ""}>${pct(d, 3)}</b> from NAV <span class="num">${price(a.nav)}</span>. Allowed ±${a.bandBps.caution / 100}%.</p></div>`;
}

// What the guard answers now, with its own price and distance, beside the round it stored earlier.
function recheck(a: BoardAsset, readAt: number) {
  const c = a.check;
  if (!c) return `<p class="recheck">The live check did not answer, so only the stored round is shown.</p>`;
  const d = distance(c), causes = c.reasons.filter(r => r !== "FALLBACK_PRICE"), off = causes.includes("NAV_DEVIATION");
  const limit = off && a.bandBps ? `, allowed ±${(c.state === "Halt" ? a.bandBps.halt : a.bandBps.caution) / 100}%` : "";
  const why = causes.length ? say([causes.includes("NO_SOURCES") ? "NO_SOURCES" : causes[0]])[0] : "All checks pass.";
  const numbers = c.median === null ? "" : ` Median <span class="num">${price(c.median)}</span>${d === null ? "" : `, <b class="num">${pct(d, 3)}</b> from NAV${limit}`}.`;
  return `<p class="recheck">Checked again at ${hm(readAt)} UTC on ${day(readAt)}: ${badge(c.state)} ${d !== null && off ? "" : esc(why)}${numbers}</p>`;
}

function card(a: BoardAsset, page: Page, selected: string) {
  const { now, board: { current, readAt } } = page;
  const old = !current || isOld(a.roundTs, now), fresh = `${a.fresh} of ${a.total}`;
  const passed = old ? "All checks passed then" : "All checks pass";
  const late = a.reasons.some(r => r === "NAV_DEVIATION" || r === "NAV_STALE") && info[a.code].late;
  const unit = a.price === null ? "No price given" : `USD${a.state === "Halt" ? ", last good. Not served." : old ? " at that round" : ""}`;
  return `<article class="card${old ? " old" : ""}${a.code === selected ? " sel" : ""}">
    <div class="top"><div><h3><button data-asset="${a.code}" aria-pressed="${a.code === selected}" aria-controls="detail">${a.code}</button></h3><p class="kind">${info[a.code].kind}</p>${info[a.code].open ? `<p class="kind"><b>${info[a.code].open}</b></p>` : ""}</div>${badge(a.state, old)}</div>
    <p class="price">${a.price === null ? "" : `<span class="num">${price(a.price)}</span> `}<span>${unit}</span></p>
    <p class="age">Last round ${span(now - a.roundTs)} ago<small>${dayHm(a.roundTs)} UTC. ${old ? `${fresh} sources were fresh then.` : `${fresh} sources fresh.`}</small></p>
    <ul class="why">${a.reasons.length ? say(a.reasons, a, a.roundTs).map(t => `<li>${esc(t)}</li>`).join("") + (late ? `<li>${late}</li>` : "") : `<li class="ok">${passed}</li>`}</ul>
    ${gauge(a, old)}${current && old ? recheck(a, readAt!) : ""}${tape(a)}</article>`;
}

function note({ now, reading, board }: Page) {
  const retry = `<button data-retry${reading ? ' aria-disabled="true"' : ""}>${reading ? "Trying" : "Try again"}</button>`;
  const { value, readAt, failed, current } = board;
  if (failed && !value) return `<div class="note err" role="alert"><p><b>Testnet is not answering, so there are no live prices to show.</b> The replay above and the run records below are saved with this page and still work.</p>${retry}</div>`;
  if (failed) return `<div class="note err" role="alert"><p><b>Testnet is not answering.</b> These are the values read at ${dayHm(readAt!)} UTC. They are not current. The replay and the run records below still work.</p>${retry}</div>`;
  if (!value) return "";
  if (!current) return `<div class="note"><p><b>Reading testnet again.</b> These values were read at ${dayHm(readAt!)} UTC.</p></div>`;
  const parts: string[] = [];
  if (value.assets.length && value.assets.every(a => isOld(a.roundTs, now))) {
    parts.push("<b>Nobody is refreshing the guard right now.</b> Our keeper on GitHub Actions does this and has paused or stopped. The prices below are from its last round. Do not treat them as current.");
  }
  const lost = value.missing.filter(m => !m.what.startsWith("Live check"));
  if (lost.length) parts.push(`<b>Not shown: ${esc(lost.map(m => m.what).join(", "))}.</b> ${esc(lost[0].reason)}.`);
  return parts.map(p => `<div class="note"><p>${p}</p></div>`).join("");
}

const skeleton = Object.keys(info).map(code => `<article class="card"><div class="top"><div><h3>${code}</h3><p class="kind">${info[code].kind}</p></div><span class="sk" style="width:92px;height:27px"></span></div><span class="sk" style="width:60%;height:32px"></span><span class="sk" style="width:80%;height:38px"></span><span class="sk" style="height:24px"></span><span class="sk" style="height:22px"></span></article>`).join("");

// The parts stay in place between reads, so a new round never moves the focus or the scroll position.
export function mountBoard(root: HTMLElement) {
  root.innerHTML = `<header><h2 id="h-assets" tabindex="-1">Assets</h2><p></p></header>
    <p class="small intro">The chain records whatever price it is fed. The weak points are the oracle input and the keys. The guard takes the median, the middle price of its sources, and compares it with the NAV, the issuer's own value per token.</p>
    <div class="card deskguard" hidden></div><h3 class="older">Three assets of our earlier demo</h3><div class="notes"></div><div class="cards"></div><div class="detail" id="detail" role="region" aria-label="Asset detail"></div>`;
  const $ = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const detail = $("#detail");
  let shown: BoardAsset | undefined;
  const paint = () => {
    const box = detail.querySelector<HTMLElement>(".dplot");
    // A hidden or collapsed plot has no size to draw into.
    if (box && shown && box.clientWidth >= 200) box.innerHTML = plot(shown, box.clientWidth, box.clientHeight);
  };
  const observer = new ResizeObserver(paint);

  return (page: Page, asset: string) => {
    const { value, readAt, failed } = page.board;
    put($("header p"), value ? `Read from testnet ${dayHm(readAt!)} UTC. Worst state first.`
      : failed ? "No live values." : "Reading the last round of three assets from testnet.");
    put($(".notes"), note(page));
    const selected = value?.assets.find(a => a.code === asset) ?? value?.assets[0];
    const cards = $(".cards");
    cards.setAttribute("aria-busy", String(!value && !failed));
    put(cards, value ? [...value.assets].sort((x, y) => rank[x.state] - rank[y.state]).map(a => card(a, page, selected!.code)).join("")
      : failed ? "" : skeleton);
    detail.hidden = !selected;
    shown = selected;
    if (selected && put(detail, detailHtml(selected, value!))) {
      observer.disconnect();
      observer.observe(detail.querySelector(".dplot")!);
    }
    paint();
  };
}

const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

function detailHtml(a: BoardAsset, { assets }: Board) {
  const { snapshot: s, schedule: c, bandBps: band } = a;
  const rows: [string, string][] = [["Price sources", info[a.code].sources]];
  if (a.nav !== null && a.navTs !== null) rows.push(["NAV", `${price(a.nav)} USD, published ${dayHm(a.navTs)}`]);
  if (a.navMaxAgeSecs !== null) rows.push(["NAV age limit", span(a.navMaxAgeSecs)]);
  if (band) rows.push(["Distance from NAV", `caution beyond ±${band.caution / 100}%, halt beyond ±${band.halt / 100}%`]);
  rows.push(["Home market", c.always_open ? "always open"
    : `where the bills it holds trade: ${c.weekday_mask === 31 ? "Mon to Fri, " : ""}${clock(c.open_minute)} to ${clock(c.close_minute)} UTC`]);
  if (a.reasons.length) rows.push(["Contract flags", `<span class="num flags">${a.reasons.join(", ")}</span>`]);
  const from = day(firstSlot(a)), to = day(a.roundTs);
  return `<div class="dleft"><div class="dhead"><h3 id="h-detail">${a.code}, ${band ? "distance from the latest NAV, in percent" : "price in USD at each round"}</h3><div class="switch" role="group" aria-label="Asset">${assets.map(x => `<button data-asset="${x.code}" aria-pressed="${x === a}">${x.code}</button>`).join("")}</div></div>
    <div class="dplot"></div><p class="key">${states.map(x => `<span>${glyph(x)} ${x.toLowerCase()}</span>`).join("")}<span>${from === to ? to : `${from} to ${to}`}, one slot is 5 minutes and keeps its last check, gaps had no round</span></p></div>
    <div><h3>Market depth</h3>${s ? `<p class="small">Reported ${dayHm(s.ts)} UTC, for the 24 hours before.</p><div class="stats"><div><b class="num">${money(s.volume24hUsd)}</b>traded</div><div><b class="num">${s.trades24h}</b>trades</div><div><b class="num">${s.uniqueTraders24h}</b>traders</div><div><b class="num">${money(s.depthUsd)}</b>in the order book</div></div><p class="small">With this little trading, one small trade sets the average price that the feed copies. In the replay, two of our own accounts made that trade.</p>`
      : `<p class="small">Not reported for ${a.code}. The guard relies on its price sources${band ? " and the NAV" : ""}.</p>`}
      <dl class="kv">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl></div>`;
}

const marks: Record<GuardState, string> = {
  Normal: '<circle cx="6" cy="6" r="5.5"/>', Caution: '<path d="M6 0 12 12H0Z"/>', Halt: '<path d="M0 0h12v12H0Z"/>',
};

// The price of each round against the band around the latest NAV.
function plot(a: BoardAsset, w: number, h: number) {
  const m = { l: 62, r: 14, t: 12, b: 50 }, right = w - m.r, bottom = h - m.b, slot = (right - m.l) / slotCount;
  const list = slots(a), nav = a.bandBps && a.nav !== null ? Number(a.nav) : null, limit = (a.bandBps?.caution ?? 0) / 1e4;
  const seen = list.flatMap(r => r?.price ? Number(r.price) : []);
  if (nav !== null) seen.push(nav * (1 - limit * 1.5), nav * (1 + limit * 1.5));
  let low = Math.min(...seen), high = Math.max(...seen);
  if (nav === null) { const pad = (high - low) * 0.25 || high * 0.01; low -= pad; high += pad; }
  const x = (i: number) => m.l + (i + 0.5) * slot, y = (v: number) => m.t + ((high - v) / (high - low)) * (bottom - m.t);
  const out: string[] = [], text = (px: number, py: number, t: string, more = "") => out.push(`<text x="${f(px)}" y="${f(py)}" ${more}>${t}</text>`);
  if (nav !== null) {
    const top = y(nav * (1 + limit)), foot = y(nav * (1 - limit));
    out.push(`<rect x="${m.l}" y="${f(top)}" width="${f(right - m.l)}" height="${f(foot - top)}" fill="var(--normal-bg)"/><path d="M${m.l} ${f(top)}H${right}M${m.l} ${f(foot)}H${right}" stroke="var(--normal)"/><path d="M${m.l} ${f(y(nav))}H${right}" stroke="var(--ink)" stroke-dasharray="2 4"/>`);
    list.forEach((r, i) => {
      if (r?.reasons.includes("NAV_STALE")) out.push(`<rect x="${f(x(i) - slot / 2)}" y="${f(top)}" width="${f(slot)}" height="${f(foot - top)}" fill="url(#hatch)"/>`);
    });
    const stale = list.findLastIndex(r => r?.reasons.includes("NAV_STALE"));
    if (stale >= 0) text(Math.max(x(stale) + slot / 2, m.l + 80), top - 6, "NAV too old", 'text-anchor="end" class="lab" style="fill:var(--caution)"');
    for (const [v, t] of [[limit, `+${limit * 100}%`], [0, "NAV 0%"], [-limit, `−${limit * 100}%`]] as const) text(m.l - 8, y(nav * (1 + v)) + 4, t, 'text-anchor="end"');
  } else if (seen.length) {
    for (const v of [high, (high + low) / 2, low]) {
      out.push(`<path d="M${m.l} ${f(y(v))}H${right}" stroke="var(--rule)"/>`);
      text(m.l - 8, y(v) + 4, price(String(v)), 'text-anchor="end"');
    }
  }
  list.forEach((r, i) => {
    if (!r) return;
    const before = list[i - 1];
    // A halted round stores no price, so the chart shades it instead of drawing one.
    if (r.price === null) out.push(`<rect x="${f(x(i) - slot / 2)}" y="${m.t}" width="${f(slot)}" height="${f(bottom - m.t)}" fill="var(--halt)" opacity=".16"/>`);
    else {
      if (before?.price) out.push(`<path d="M${f(x(i - 1))} ${f(y(Number(before.price)))}L${f(x(i))} ${f(y(Number(r.price)))}" stroke="var(--ink)" stroke-width="2"/>`);
      out.push(`<circle cx="${f(x(i))}" cy="${f(y(Number(r.price)))}" r="${slot < 7 ? 2.5 : 4}" fill="var(--ink)" stroke="var(--card)" stroke-width="1.5"/>`);
    }
    const k = Math.min(10, slot + 1.5) / 12;
    out.push(`<g transform="translate(${f(x(i) - 6 * k)} ${bottom + 10}) scale(${k.toFixed(2)})" fill="${color[r.state]}">${marks[r.state]}</g>`);
  });
  const halted = list.findLastIndex(r => r?.state === "Halt"), late = halted > slotCount * 0.6;
  if (halted >= 0) text(x(halted) + (late ? -slot : slot), bottom - 8, "halted: no price given", `class="lab" style="fill:var(--halt)" text-anchor="${late ? "end" : "start"}"`);
  out.push(`<path d="M${m.l} ${bottom}H${right}" stroke="var(--rule-2)"/>`);
  text(m.l - 8, bottom + 19, "State", 'text-anchor="end" style="font-family:var(--sans)"');
  for (const i of w < 480 ? [0, 32, 63] : [0, 16, 32, 48, 63]) {
    text(x(i), h - 6, hm(firstSlot(a) + i * bucketSecs), `text-anchor="${i === 0 ? "start" : i === 63 ? "end" : "middle"}"`);
  }
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${a.code} by round, ${dayHm(firstSlot(a))} to ${dayHm(a.roundTs)} UTC"><defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="var(--caution-bg)"/><path d="M0 0V6" stroke="var(--caution)" stroke-width="2"/></pattern></defs>${out.join("")}</svg>`;
}
