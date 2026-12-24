import { reasonNames, resolution } from "./guard.js";
import { end, replay, start, summary, type Options, type Row, type Year } from "./year.js";

const seconds = (iso: string) => Date.parse(iso) / 1000;
// The false round of 22 February 2026, and the two loans that were taken on it on mainnet.
export const falseRound = seconds("2026-02-22T00:15:22Z");
export const loans = [seconds("2026-02-22T00:22:09Z"), seconds("2026-02-22T00:24:27Z")];

const utc = (time: number) => new Date(time * 1000).toISOString().slice(0, 16).replace("T", " ");
export const usd = (price?: bigint) => price === undefined ? "no price" : (Number(price / 10n ** 9n) / 1e5).toFixed(5);

export const cases: [name: string, options: Options][] = [
  ["Demo settings", {}],
  ...[1, 2, 3, 4, 5].map((n): [string, Options] => [`Copies ${n} min late`, { late: n * 60 }]),
  ["Reflector read directly", { direct: true }],
  ["Same, no round from 600 s", { direct: true, directMaxAge: 600 }],
  ["Value at most 1 hour old", { navMaxAge: 3600 }],
  ["One feed", { oneFeed: true }],
  ["One feed, wait of 12 hours", { oneFeed: true, wait: 43_200 }],
];

// The prices that a pool would have read when the two loans were taken.
export const atLoans = (year: Year, silence?: [number, number]) =>
  replay(year, { reads: loans, silence }).filter(r => !r.observed);

// What three pools would have read, one on each price and one on both compared. The market pool reads the median of the
// fresh feeds, the value pool the feed of the value. Blend refuses a price that is older than a day.
const pools: [name: string, price: (row: Row) => bigint | undefined][] = [
  ["Market price alone", r => r.market],
  ["Published value alone", r => r.time - r.published.round > 86_400 ? undefined : r.published.price],
  ["Both, compared", r => r.price],
];
export const sideBySide = (year: Year) => {
  const rows = replay(year, { reads: loans });
  return pools.map(([name, price]) => ({
    name, atLoans: rows.filter(r => !r.observed).map(price),
    minutes: rows.filter(r => r.observed && price(r) === undefined).length * resolution / 60,
  }));
};

export function report(year: Year) {
  const table = cases.map(([name, options]) => ({ name, ...summary(replay(year, options)) }));
  const [demo] = table;
  const row = (name: string, ...cells: (string | number)[]) => name.padEnd(27) + cells.map(c => String(c).padStart(9)).join("");
  const observed = atLoans(year), silent = atLoans(year, [falseRound, loans[1]]);
  return [
    `USTRY on Stellar mainnet, ${utc(start)} to ${utc(end)} UTC, ${demo.observes} observes`,
    "",
    row("No price for the borrower", "stops", "minutes", "longest"),
    ...table.map(t => row(t.name, t.stops.length, t.minutes, t.longest)),
    "",
    "Stops with the demo settings",
    ...demo.stops.map(s => `${utc(s.time)}  ${s.minutes} min  ${reasonNames(s.reasons).join(", ")}`),
    "",
    `22 February, market ${usd(observed[0].market)}: price served at the loans of 00:22:09 and 00:24:27`,
    `Observed every 5 minutes                            ${observed.map(r => usd(r.price)).join("  ")}`,
    `No observe since 00:10:30, values still published   ${silent.map(r => usd(r.price)).join("  ")}`,
    "",
    "The pool reads              at the two loans of 22 February   minutes without a price",
    ...sideBySide(year).map(p => p.name.padEnd(27) + p.atLoans.map(usd).join("  ").padStart(22) + String(p.minutes).padStart(36)),
    "",
    `Served on a value over 1 h old                      ${demo.oldValues} observes, at most ${(demo.oldestValue / 3600).toFixed(1)} h`,
    `Highest price served                                ${demo.abovePercent.toFixed(2)}% above the value`,
    `Market furthest below value                         ${demo.below.percent.toFixed(2)}%, ${utc(demo.below.time)}`,
    `Observes with a fall in memory                      ${demo.falls}`,
  ].join("\n");
}
