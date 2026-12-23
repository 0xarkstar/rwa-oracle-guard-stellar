import type { Chart, Mark, Tone } from "./hero";
import { hms } from "./html";

const colors: Record<Tone, string> = { naive: "#ff8b70", guard: "#6ee0ad", watch: "#b3beff", plain: "#f3f0e8" };
const night = "#1d2027", dim = "#a3a9b5", grid = "#30343d", soft = "#c3c8d1";
const halo = `stroke:${night};stroke-width:4px;paint-order:stroke;`;

// Real time on the x axis at one scale. The quiet stretches between the segments are cut out.
export function scale({ segments, range: [low, high], cut }: Pick<Chart, "segments" | "range" | "cut">, w: number, h: number, room = w < 480 ? 66 : 110) {
  const narrow = w < 480, compact = w < 745;
  const m = { l: 40, r: room, t: 12, b: 46 }, gap = narrow ? 40 : 54;
  const secs = segments.reduce((n, [a, b]) => n + b - a, 0);
  const perSec = Math.max(0, w - m.l - m.r - gap * (segments.length - 1)) / secs;
  let left = m.l;
  const parts = segments.map(([a, b]) => {
    const part = { a, b, x: left };
    left += (b - a) * perSec + gap;
    return part;
  });
  const x = (ts: number) => {
    const part = parts.findLast(p => p.a <= ts) ?? parts[0];
    return part.x + (Math.min(Math.max(ts, part.a), part.b) - part.a) * perSec;
  };
  // `down` is a share of the height, from the top. A cut price axis gives the low part, with the NAV band, the most room.
  const down = (share: number) => m.t + share * (h - m.t - m.b);
  const between = (value: number, top: number, bottom: number, from: number, to: number) => down(from + ((top - value) / (top - bottom)) * (to - from));
  const y = (value: number) => !cut ? between(value, high, low, 0, 1)
    : value >= cut[1] ? between(value, high, cut[1], 0, 0.3) : between(value, cut[0], low, 0.4, 1);
  return { narrow, compact, m, gap, parts, x, y, down, w, h, bottom: h - m.b, right: w - m.r };
}
export type Scale = ReturnType<typeof scale>;
// A chart at one size: where a time lies, and the drawing up to a time.
export type Picture = { x: (ts: number) => number; draw: (ts: number, cut: number) => string };

type Box = [left: number, top: number, right: number, bottom: number];
const meets = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

// Draws everything up to `ts` and nothing later. `cut` is the animated right edge in px.
export function draw(s: Scale, chart: Chart, ts: number, cut: number, measure = (label: string) => label.length * 6.7) {
  const { narrow, compact, m, gap, parts, x, y, down, w, h, bottom, right } = s;
  const { feed, haltTs, normalTs = Infinity, start, band, cut: skipped } = chart, { backTs = Infinity } = feed;
  const f = (n: number) => n.toFixed(1);
  const fed = ts >= feed.ts, halted = ts >= haltTs, normal = ts >= normalTs, back = ts >= backTs;
  // A short lead keeps the current price visible at the first step and right after a jump.
  const end = Math.min(cut + 14, right);
  const shapes: string[] = [], labels: string[] = [], taken: Box[] = [];
  const text = (px: number, py: number, str: string, { anchor = "start", color = dim, bold = false, size = 12, style = "" } = {}) =>
    labels.push(`<text x="${f(px)}" y="${f(py)}" text-anchor="${anchor}"${bold ? ' class="lab"' : ""} style="fill:${color};font-size:${size}px;${style}">${str}</text>`);

  for (const v of chart.levels) {
    shapes.push(`<path d="M${m.l} ${f(y(v))}H${right}" stroke="${grid}"/>`);
    text(m.l - 7, y(v) + 4, v.toFixed(2), { anchor: "end" });
  }
  shapes.push(`<rect x="${m.l}" width="${f(Math.max(0, right - m.l))}" y="${f(y(band[1]))}" height="${f(y(band[0]) - y(band[1]))}" fill="${colors.guard}" opacity=".13"/>`);

  if (skipped) {
    const [low, high] = [y(skipped[0]), y(skipped[1])];
    shapes.push(`<rect x="${m.l}" y="${f(high)}" width="${f(Math.max(0, right - m.l))}" height="${f(low - high)}" fill="url(#cut)"/>`);
    text(m.l - 7, (low + high) / 2 + 4, "cut", { anchor: "end", color: soft });
  }

  const cuts: [middle: number, minutes: string][] = [];
  parts.slice(1).forEach((part, i) => {
    const left = part.x - gap, middle = left + gap / 2, minutes = `${Math.round((part.a - parts[i].b) / 60)} min`;
    shapes.push(`<rect x="${f(left)}" y="${m.t}" width="${gap}" height="${f(bottom - m.t)}" fill="url(#cut)"/>`);
    cuts.push([middle, minutes]);
  });

  const step = narrow ? Infinity : compact ? 60 : 30;
  parts.forEach((part, i) => {
    if (step > 30 && i === 0) return;
    const first = Math.ceil(part.a / Math.min(step, 60)) * Math.min(step, 60);
    for (let t = first; t <= part.b && (t === first || step < Infinity); t += step) {
      if (x(t) > right - 26 && t !== first) continue;
      shapes.push(`<path d="M${f(x(t))} ${bottom + 21}v4" stroke="${dim}"/>`);
      text(x(t), h - 5, narrow ? hms(t).slice(0, 5) : hms(t), { anchor: narrow ? "start" : "middle" });
    }
  });

  // The feed is a thick solid line. The guard is thin, and dashed while its price is only the last good one.
  const feedX = x(feed.ts), haltX = halted ? Math.min(end, x(haltTs)) : end, risen = fed && end > feedX;
  const backX = back ? Math.min(end, x(backTs)) : end, normalX = normal ? Math.min(end, x(normalTs)) : end, high = risen && !back;
  shapes.push(`<path d="M${m.l} ${f(y(start))}H${f(risen ? feedX : end)}${risen ? `V${f(y(feed.price))}H${f(backX)}${back ? `V${f(y(start))}H${f(end)}` : ""}` : ""}" fill="none" stroke="${colors.naive}" stroke-width="5" stroke-linejoin="round"/>`);
  shapes.push(`<path d="M${m.l} ${f(y(start))}H${f(haltX)}" stroke="${colors.guard}" stroke-width="2.5"/>`);
  if (end > haltX) shapes.push(`<path d="M${f(haltX)} ${f(y(start))}H${f(normalX)}" stroke="${colors.guard}" stroke-width="3" stroke-dasharray="7 5"/>`);
  if (normal) shapes.push(`<path d="M${f(normalX)} ${f(y(start))}H${f(end)}" stroke="${colors.guard}" stroke-width="2.5"/>`);

  // The guard's state in words, under the prices.
  const state = (from: number, to: number, word: string, fill: string, color: string) => {
    shapes.push(`<rect x="${f(from)}" y="${bottom + 3}" width="${f(Math.max(0, to - from))}" height="16" fill="${fill}"/>`);
    if (to - from > word.length * 9 + 8) text(from + 6, bottom + 15, word, { bold: true, size: 12, color });
  };
  state(m.l, haltX, "NORMAL", "#123826", colors.guard);
  if (halted) state(haltX, normalX, "HALT", colors.naive, "#15171c");
  if (normal) state(normalX, end, "NORMAL", "#123826", colors.guard);

  const tag = (value: number, name: string, color: string, note = "") => {
    const left = end + 8, top = y(value);
    text(left, top - 3, name, { bold: true, size: narrow ? 12 : 13, color, style: halo });
    text(left, top + 19, value.toFixed(2), { size: 15, color, style: "font-weight:700;" + halo });
    if (note) text(left, top + 41, note, { size: 12, color: soft, style: "font-family:var(--sans);" + halo });
    taken.push([left - 2, top - 16, left + (narrow ? 58 : 100), top + (note ? 48 : 28)]);
  };
  if (high) tag(feed.price, narrow ? "Feed" : "Market feed", colors.naive);
  tag(start, halted && !normal ? "Last good" : high ? "Guard" : narrow ? "Both" : "Feed and guard", colors.guard, chart.bandLabel);

  // The halt label below is drawn without checking the cuts, so its box is taken first.
  if (halted) {
    const label = compact ? "Guard halts" : `Guard halts ${hms(haltTs)}`, top = Math.max(down(0.393), y(feed.price) + 34);
    taken.push([haltX - 3, down(0.25), haltX + 8 + Math.max(measure(label), compact ? 0 : measure("gives no price")) + 4, top + (compact ? 5 : 21)]);
  }
  for (const [middle, minutes] of cuts) {
    const top = compact ? down(skipped ? 0.6 : 0.66) : down(0.5) - 2;
    const box: Box = [middle - 20, top - 13, middle + 20, top + (compact ? 5 : 19)];
    // On a small chart the price tag can stand here for a step. The hatching still shows the cut.
    if (compact && taken.some(other => meets(box, other))) continue;
    text(middle, top, minutes, { anchor: "middle", bold: true, size: 12, color: soft, style: halo });
    if (!compact) text(middle, top + 14, "cut", { anchor: "middle", bold: true, size: 12, color: soft, style: halo });
    taken.push(box);
  }

  const shown = chart.marks.filter(mark => mark.ts <= ts);
  const pin = (px: number, value: number) => taken.push([px - 6, y(value) - 6, px + 6, y(value) + 6]);
  if (halted) {
    // Below the feed's own tag, which stands close by while the replay is at this step.
    const label = compact ? "Guard halts" : `Guard halts ${hms(haltTs)}`, top = Math.max(down(0.393), y(feed.price) + 34);
    shapes.push(`<path d="M${f(haltX)} ${f(down(0.25))}V${bottom + 3}" stroke="${colors.plain}" stroke-width="1.5"/>` +
      `<rect x="${f(haltX - 5)}" y="${f(y(start) - 5)}" width="10" height="10" fill="${colors.guard}" stroke="${night}" stroke-width="2"/>`);
    // On a small phone the returning feed takes its place. The strip below still says HALT.
    if (!back || haltX + 8 + measure(label) + 4 < backX) text(haltX + 8, top, label, { bold: true, size: 13, color: colors.plain, style: halo });
    if (!compact) text(haltX + 8, top + 16, "gives no price", { bold: true, size: 13, color: colors.guard, style: halo });
    pin(haltX, start);
  }
  if (risen) taken.push([feedX - 4, y(feed.price), feedX + 4, y(start)]);
  if (back) taken.push([backX - 4, y(feed.price), backX + 4, y(start)]);
  for (const { ts: t, on, shape, tone } of shown) {
    const px = x(t), py = y(on);
    if (t === ts) shapes.push(`<circle cx="${f(px)}" cy="${f(py)}" r="10" fill="none" stroke="${colors.plain}" stroke-width="1.5"/>`);
    shapes.push(shape ? `<path d="M${f(px)} ${f(py - 7)}l7 7-7 7-7-7Z" fill="${colors[tone]}"/>`
      : `<circle cx="${f(px)}" cy="${f(py)}" r="5" fill="${tone === "naive" ? colors.plain : colors[tone]}" stroke="${night}" stroke-width="2"/>`);
    pin(px, on);
  }
  // A step without a mark of its own still gets a point at the current price.
  if (!shown.some(mark => mark.ts === ts) && ts !== haltTs) {
    shapes.push(`<circle cx="${f(cut)}" cy="${f(y(fed && !back ? feed.price : start))}" r="5" fill="${colors.plain}" stroke="${night}" stroke-width="2"/>`);
  }

  // Labels go where they fit, the current step first. On a phone only that one is written.
  const place = ({ ts: t, on, label, tone, shape }: Mark) => {
    const px = x(t), py = y(on), wide = measure(label);
    const rows = shape ? [py + 4.5] : on === feed.price ? [py - 11, py + 20] : [py - 11, py - 24, py - 37, ...(py + 24 < bottom ? [py + 20] : [])];
    // Leave the room on the right to a mark that follows closely.
    const crowded = shown.some(other => other.on === on && other.ts > t && x(other.ts) - px < wide);
    const start: [string, number, number] = ["start", px - 5, px - 5], end: typeof start = ["end", px + 5, px + 5 - wide];
    for (const row of rows) {
      const sides: [string, number, number][] = shape ? [["end", px - 13, px - 13 - wide], ["start", px + 13, px + 13]]
        : [...(crowded ? [end, start] : [start, end]), ["middle", px, px - wide / 2]];
      for (const [anchor, tx, left] of sides) {
        // Neighbours on one line keep a gap of a few pixels, or they read as one word.
        const box: Box = [left - 4, row - 13, left + wide + 4, row + 5];
        if (left < m.l || left + wide + 4 > w || box[1] < 0 || taken.some(other => meets(box, other))) continue;
        taken.push(box);
        return text(tx, row, label, { anchor, bold: true, size: 13, color: colors[tone], style: halo });
      }
    }
  };
  [...shown].sort((a, b) => Number(b.ts === ts) - Number(a.ts === ts))
    .filter(mark => mark.label && (!narrow || mark.ts === ts)).forEach(place);

  const label = `Price against time. ${fed && !back ? `The market feed is at ${feed.price.toFixed(2)}` : `Feed and guard are both at ${start.toFixed(2)}`}` +
    (halted && !normal ? `, the guard is in HALT and gives no price. Its last good price is ${start.toFixed(2)}.` : ".");
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}"><defs><pattern id="cut" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="7" height="7" fill="${night}"/><path d="M0 0V7" stroke="#4a505d" stroke-width="2"/></pattern></defs>${shapes.join("")}${labels.join("")}</svg>`;
}
