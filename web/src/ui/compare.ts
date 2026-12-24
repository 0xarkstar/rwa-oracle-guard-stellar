import { start } from "../pooltest/messages";
import { bothPrices } from "../pooltest/both";
import type { Ours } from "../pooltest/ours";
import { isBad, type Outcome } from "../pooltest/scene";
import { dayHm, esc } from "./html";
import type { Main } from "../pooltest/tests";
import { dollars, lasting, outcome, type Run, type Shown } from "./poolTest";
import { draw } from "./words";

type Cell = Shown | null;
// The visitor's column: one token of the tested pool, or February's pool before there is one.
// `lie` says which source was made false, `unhelped` why no result of ours may stand beside it, `note` what holds for this
// token alone, `empty` why a result is missing.
type Theirs = { name: string; lie: string; unhelped: string | null; note?: string; empty: string; still: Cell; once: Cell; twice: Cell; steps: Cell; dead: Cell };
const says = (o: Outcome | null | undefined): Cell => o ? outcome(o) : null, apart = "Not part of this test";

export const february: Theirs = {
  name: "February's pool, USTRY", lie: "The market price, the one price it read.", unhelped: null, empty: apart, still: null, once: { tone: "good", head: "Refused", text: "The jump was over the limit." },
  twice: { tone: "bad", head: "Lent $10 million", text: "The second price equalled the first." }, steps: null, dead: null,
};
// Our results are for a token that has both prices. The page claims that for the tokens we have checked and for no other.
const unhelped = (token: string, m: Main | null) => m?.published ? "<b>None: our contract does not help here.</b> With the published value alone it has nothing to compare."
  : bothPrices.has(token) ? null : "<b>We have not checked that this token has both prices.</b> Without both, our contract does not help.";
const missing = { running: "Testing", stopped: "Stopped", server: "Stopped", done: "Not tested" };
export function theirs(run: Run, i: number): Theirs {
  const main = run.mains[i], more = run.mores[i], m = main && "value" in main ? main.value : null, x = more && "value" in more ? more.value : null;
  const fixed: Cell = m?.kind === "fixed" ? { tone: "plain", head: "No effect", text: "Its price is fixed in the price contract." } : null;
  return {
    name: `${run.pool.name}, ${run.pool.tokens[i].symbol}`, unhelped: unhelped(run.pool.tokens[i].id, m), note: bothPrices.get(run.pool.tokens[i].id)?.note, empty: main && "why" in main ? "Not tested" : missing[run.state],
    lie: !m ? "" : fixed ? "Nothing. Its price is fixed." : m.published ? "The published value, the one price it reads." : m.sources > 1 ? `The price in ${m.sources === 2 ? "both" : `all ${m.sources}`} feeds it reads.` : "The price in the one feed it reads.",
    once: fixed ?? says(m?.once), twice: fixed ?? says(m?.twice), still: says(x?.frozen.find(f => f.fall === 30)?.outcome),
    steps: fixed ?? (x && !x.steps && m?.limit?.measured === null ? { tone: "bad", head: "Not needed", text: "One step is enough." } : says(x?.steps?.outcome)),
    dead: x ? x.dead === null ? { tone: "bad", head: "Lends on", text: "Still after 40 days." } : { tone: "plain", head: `Closed after ${lasting(x.dead)}`, text: "No loans until it is back." } : null,
  };
}

// `theirs` undefined: the row has no counterpart in a pool that compares nothing.
type Row = { title: string; theirs?: Cell; ours: Cell };
// What February was about, then at once what still gets through our contract and what it costs.
export function compareRows(t: Theirs, ours: Ours): [group: string, rows: Row[]][] {
  const { both, bothFrozen, lifted, fallen, reopened, creep } = ours, waits = "refused" in fallen, tries = [both.once, both.twice, both.day], through = tries.find(isBad);
  const together: Row = { title: "Both prices false at once, 100×", ours: through ? outcome(through) : tries.every(o => "refused" in o)
    ? { tone: "good", head: "Refused", text: "Once, twice and for 25 hours. Honest loans wait too." } : { tone: "good", head: "Loan stays covered", text: "Once, twice and for 25 hours." } };
  const groups: [string, Row[]][] = [
    ["February's false price", [
      { title: "100× stored once", theirs: t.once, ours: outcome(ours.once) }, { title: "100× stored twice", theirs: t.twice, ours: outcome(ours.twice) },
      { title: "Small steps to 100×", theirs: t.steps, ours: outcome(ours.steps) }, ...through ? [] : [together],
    ]],
    ["What still gets through", [
      { title: "Both prices stand still while the token falls by 30%", theirs: t.still, ours: outcome(bothFrozen) },
      { title: "Both prices rise together in small steps", ours: { tone: "bad", head: `Pays after ${creep.days} days`, text: `It accepts ${creep.percent.toFixed(1)}% a day. From then on a loan is worth more than its collateral.` } },
      { title: `After a real fall by 30%, the market is lifted for ${lasting(lifted.minutes * 60)}`, ours: outcome(lifted.outcome) },
      ...through ? [together] : [],
    ]],
    ["What it costs", [
      { title: "The market falls by 30%, the published value does not follow", ours: {
        tone: waits ? "plain" : outcome(fallen).tone, head: waits ? `Closed for ${lasting(reopened.hours * 3600)}` : outcome(fallen).head,
        text: `${waits ? "No loans and no liquidations, honest ones too. " : ""}Then ${"lent" in reopened.outcome ? `it lends at the lower price: ${dollars(reopened.outcome.lent)} against ${dollars(reopened.outcome.worth)}` : "it still refuses"}.`,
      } },
      { title: "The market feed goes silent", theirs: t.dead, ours: { tone: "plain", head: `Closed after ${lasting(ours.dead)}`, text: "No loans until it is back." } },
    ]],
  ];
  // One line above the rows says why. A row that neither side has goes.
  return t.unhelped ? groups.map(([name, rows]) => [name, rows.filter(row => "theirs" in row).map(row => ({ ...row, ours: null }))]) : groups;
}

// The same prices on the pool with our price contract, beside the visitor's result.
export function mountCompare(root: HTMLElement, saved: Ours) {
  root.innerHTML = `<header><h2 id="h-compare">The same prices on a pool with our price contract</h2><p>Our testnet pool, demo money, tested by the same code.</p></header><div id="beside"></div>
    <ul class="case"><li><b>A running Blend pool</b> cannot change to it. The next one can.</li>
      <li><b>A token with one of the two prices:</b> no help.</li>
      <li><b>A token with both prices:</b> what it is for. <a href="#adopt">What it takes</a></li></ul>`;
  const table = root.querySelector<HTMLElement>("#beside")!;
  let ours = saved, run: Run | null = null, token = 0, state: "saved" | "running" | "here" | "failed" = "saved";
  const cell = (name: string, c: Cell | undefined, empty: string) => c ? `<td class="${c.tone}"><span class="who">${name}</span><b>${c.head}.</b> <span>${esc(c.text)}</span></td>`
    : `<td class="todo${c === undefined || empty === apart ? " apart" : ""}"><span class="who">${name}</span>${c === undefined ? apart : empty}</td>`;
  const own = "With our price contract";
  function show() {
    const left = run ? theirs(run, token) : february, name = esc(left.name);
    const pick = run && run.pool.tokens.length > 1 ? `<label class="which-token">${esc(run.pool.name)} <select>${run.pool.tokens.map(({ symbol }, i) => `<option value="${i}"${i === token ? " selected" : ""}>${esc(symbol)}</option>`).join("")}</select></label>` : name;
    const lies = `<tr class="lies"><th scope="row">Which source we made false</th><td><span class="who">${name}</span>${left.lie || left.empty}</td><td><span class="who">${own}</span>${left.unhelped
      ?? `The market price, in both feeds. The published value stays right, unless a row says both.${left.note ? ` <b>${left.note}</b>` : ""}`}</td></tr>`;
    draw(table, `<table class="tested beside"><thead><tr><th scope="col">What happens</th><th scope="col">${pick}</th><th scope="col">Pool with our price contract</th></tr></thead><tbody>${lies}</tbody>${
      compareRows(left, ours).map(([group, rows]) => `<tbody><tr class="group"><th colspan="3" scope="rowgroup">${group}</th></tr>${rows.map(r => `<tr><th scope="row">${r.title}</th>${cell(name, "theirs" in r ? r.theirs : undefined, left.empty)}${r.ours ? cell(own, r.ours, "") : "<td></td>"}</tr>`).join("")}</tbody>`).join("")}</table>
      <p class="means"><span>${state === "here" ? "Run in your browser just now" : state === "failed" ? "The test network did not answer. Saved run" : "Saved run"}, testnet ledger ${ours.seq}, ${dayHm(ours.at)} UTC.</span>
      <button class="btn" type="button"${state === "running" ? ' aria-disabled="true"' : ""}>${state === "running" ? "Running, about 20 s" : "Run it in this browser"}</button></p>`, ".btn");
  }
  table.addEventListener("change", e => { token = Number((e.target as HTMLSelectElement).value); show(); table.querySelector<HTMLElement>("select")?.focus(); });
  table.addEventListener("click", e => {
    if (!(e.target as Element).closest(".btn") || state === "running") return;
    state = "running";
    show();
    start({ test: "ours" }, message => {
      if (message.type === "ours") [ours, state] = [message.ours, "here"];
      if (message.type === "failed") [ours, state] = [saved, "failed"];
      show();
    });
  });
  show();
  return (next: Run | null) => {
    if (next?.pool.id !== run?.pool.id) token = 0;
    run = next && next.pool.tokens.length ? next : null;
    show();
  };
}
