import { usd } from "../data/format";
import type { GuardState } from "../data/live";

// All times on the page are UTC. `ts` is Unix seconds.
export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const iso = (ts: number) => new Date(ts * 1000).toISOString();
export const hms = (ts: number) => iso(ts).slice(11, 19);
export const hm = (ts: number) => iso(ts).slice(11, 16);
const dayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export const day = (ts: number) => dayFormat.format(ts * 1000);
export const dayYear = (ts: number) => `${day(ts)} ${iso(ts).slice(0, 4)}`;
export const dayHm = (ts: number) => `${day(ts)} ${hm(ts)}`;

// Five decimals for display. The data layer keeps every digit.
export function price(value: string | null) {
  if (value === null) return "none";
  const n = Number(value);
  return n < 0.5 ? n.toFixed(5) : n.toFixed(5).replace(/0$/, "");
}
export const raw = (value: string) => price(usd(value));
export const money = (value: string) => "$" + Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
export const pct = (x: number, places = 2) => `${x < 0 ? "−" : "+"}${Math.abs(x * 100).toFixed(places)}%`;

const expert = "https://stellar.expert/explorer/testnet/";
export const contractUrl = (id: string) => `${expert}contract/${id}`;
// Hashes also come from RPC answers, so anything else than a hash gets no link.
const isHash = (text: string) => /^[0-9a-f]{64}$/.test(text);
const txHref = (hash: string, label: string) => `href="${expert}tx/${hash}" target="_blank" rel="noopener" ` +
  `aria-label="${esc(label)}: transaction ${hash.slice(0, 8)} on stellar.expert"`;
export const txLink = (hash: string, label: string) => !isHash(hash) ? "" :
  `<a class="tx num" ${txHref(hash, label)}>${hash.slice(0, 4)}…${hash.slice(-4)}</a>`;
// A result that links to the transaction behind it.
export const proof = (text: string, hash: string) => !isHash(hash) ? esc(text) : `<a class="proof" ${txHref(hash, text)}>${esc(text)}</a>`;

// Circle, triangle, square: the same shapes everywhere a state appears.
const shapes: Record<GuardState, string> = {
  Normal: '<circle cx="6" cy="6" r="5"/>', Caution: '<path d="M6 1 11.4 11H.6Z"/>', Halt: '<path d="M1 1h10v10H1Z"/>',
};
export const glyph = (s: GuardState) => `<svg class="glyph" viewBox="0 0 12 12" aria-hidden="true">${shapes[s]}</svg>`;
export const badge = (s: GuardState, was = false) =>
  `<span class="state ${s}${was ? " was" : ""}">${glyph(s)}${was ? "Was " : ""}${s}</span>`;

const written = new WeakMap<Element, string>();
// What tells one control from another after its section was drawn again.
const identity = (e: Element) =>
  [e.tagName, e.className, e.getAttribute("href"), e.getAttribute("data-asset"), e.getAttribute("data-retry")].join("|");

// Replaces the content only when it changed, and gives the focus back to the same control.
// A control that is gone hands the focus to the heading of its section.
export function put(root: HTMLElement, html: string) {
  if (written.get(root) === html) return false;
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  const key = active && identity(active);
  root.innerHTML = html;
  written.set(root, html);
  if (key !== null) {
    const next = [...root.querySelectorAll<HTMLElement>("a, button")].find(e => identity(e) === key)
      ?? root.closest("section")?.querySelector<HTMLElement>("h2");
    next?.focus({ preventScroll: true });
  }
  return true;
}

export const repository = "https://github.com/0xarkstar/rwa-oracle-guard-stellar";
// How the year of real prices was replayed, and what the replay leaves out.
// The list of what contracts/collateral_price does not stop.
export const ruleLimits = `${repository}/blob/main/contracts/README.md#lending-at-the-lower-price`;
export const replayConditions = `${repository}/blob/main/docs/replay.md`;
