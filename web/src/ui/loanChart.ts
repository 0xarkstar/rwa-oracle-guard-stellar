import { scale, type Picture } from "./chart";
import type { LoanChart } from "./hero";

const coral = "#ff8b70", amber = "#f5c46b", green = "#6ee0ad", chalk = "#f3f0e8", soft = "#c3c8d1", night = "#1d2027";
const halo = `stroke:${night};stroke-width:4px;paint-order:stroke;`;

// Two feeds against the issuer's value.
export function loanPicture(chart: LoanChart, w: number, h: number, measure: (label: string) => number): Picture {
  const { segments, low, high, feeds, loans } = chart;
  const { m, x, y, bottom, right, parts, gap } = scale({ segments, range: [low, high] }, w, h, 18);
  const f = (n: number) => n.toFixed(1), loanX = x(loans[0]), half = measure("Loan requests") / 2, [first, second] = feeds;
  const text = (px: number, py: number, label: string, color: string, anchor = "start") =>
    `<text x="${f(px)}" y="${f(py)}" text-anchor="${anchor}" class="lab" style="fill:${color};${halo}">${label}</text>`;
  const axis = (value: number) => `<path d="M${m.l} ${f(y(value))}H${right}" stroke="#30343d"/>` +
    `<text x="${m.l - 7}" y="${f(y(value) + 4)}" text-anchor="end">${value.toFixed(2)}</text>`;

  return { x, draw: (ts, cut) => {
    const end = Math.min(cut + 6, right), asked = ts >= loans[0];
    // The dot and the label follow the drawn edge, which trails the clock while a step plays.
    const drawn = (when: number, shift: number) => ts >= when && end > x(when) + shift;
    const risen = drawn(second.up, 4) && !drawn(second.down, 4);
    // The three lines start at one value, so they lie side by side.
    const feed = (at: LoanChart["feeds"][number], shift: number, color: string, wide: number) => {
      const turns = [[at.up, y(high) - 3], [at.down, y(low) - 5]].filter(([when]) => drawn(when, shift));
      const line = turns.map(([when, to]) => `${f(x(when) + shift)}V${f(to + shift)}H`).join("");
      return `<path d="M${m.l} ${f(y(low) - 5 + shift)}H${line}${f(end)}" fill="none" stroke="${color}" stroke-width="${wide}"/>`;
    };
    const skipped = parts.slice(1).map((part, i) => `<rect x="${f(part.x - gap)}" y="${m.t}" width="${gap}" height="${f(bottom - m.t)}" fill="url(#skip)"/>` +
      text(part.x - gap / 2, y((low + high) / 2), `${Math.round((part.a - parts[i].b) / 60)} min`, soft, "middle")).join("");
    const both = `Both feeds, ${(risen ? high : low).toFixed(2)}`, room = loanX - x(second.up) > measure(both) + 24;
    const name = !risen ? text(m.l + 8, y(low) - 16, both, coral)
      : room ? text(x(second.up) + 14, y(high) + 22, both, coral)
      // The smallest phones have no room for the whole label beside the axis.
      : text(x(first.up) - 8, y(high) + 5, x(first.up) - m.l > measure(both) + 12 ? both : both.replace("Both feeds", "Feeds"), coral, "end");
    const mark = !asked ? "" : `<rect x="${f(loanX)}" y="${m.t}" width="${f(Math.max(2, Math.min(end, x(loans[1])) - loanX))}" height="${f(bottom - m.t + 8)}" fill="${chalk}" opacity=".16"/>` +
      `<path d="M${f(loanX)} ${m.t}V${f(bottom + 24)}" stroke="${chalk}" stroke-width="1.5" stroke-dasharray="3 4"/>` +
      text(Math.min(right - half, (loanX + x(loans[1])) / 2), h - 5, "Loan requests", chalk, "middle");
    const label = `Price against time. ${risen ? `Both feeds are at ${high.toFixed(2)}` : `Both feeds are at ${low.toFixed(2)}`}, the issuer's value stays at ${low.toFixed(2)}.` +
      (asked ? ` The loans were requested while both feeds were at ${high.toFixed(2)}.` : "");
    return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}"><defs><pattern id="skip" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="7" height="7" fill="${night}"/><path d="M0 0V7" stroke="#4a505d" stroke-width="2"/></pattern></defs>${
      axis(high)}${axis(low)}${skipped}${mark}<path d="M${m.l} ${f(y(low) + 5)}H${f(end)}" stroke="${green}" stroke-width="4"/>${
      feed(first, 0, coral, 4)}${feed(second, 4, amber, 3)}<circle cx="${f(end)}" cy="${f(y(risen ? high : low))}" r="6" fill="${chalk}"/>${
      name}${text(m.l + 8, y(low) + 24, `Issuer's value, ${low.toFixed(2)}`, green)}</svg>`;
  } };
}
