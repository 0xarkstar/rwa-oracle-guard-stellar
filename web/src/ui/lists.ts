import { isBlendReplay } from "../data/blendReplay";
import { chainEvents } from "../data/chainEvents";
import { deployment } from "../data/deployment";
import type { Challenge, Consumer, ConsumerSide } from "../data/live";
import { runs } from "../data/runs";
import { badge, contractUrl, day, dayHm, esc, hms, put, txLink } from "./html";
import type { Held, Page } from "./page";
import { claims, runCopy, shownRuns } from "./runs";

// When the values on screen were read, and whether they still count.
function reading<T>({ value, readAt, failed, current }: Held<T>) {
  if (!value) return failed ? "Testnet is not answering." : "Reading from testnet.";
  return `Read ${dayHm(readAt!)} UTC.${current ? "" : failed ? " Not current: testnet is not answering." : " Reading again."}`;
}

const ended: Record<string, string> = {
  Accepted: "Upheld", Rejected: "Rejected", Expired: "Expired", Refunded: "Refunded",
};
const verdicts: Record<string, (c: Challenge) => string> = {
  Accepted: c => `The contract returned the watcher's ${c.bond} tUSDC bond${c.reward ? ", plus the reward" : ""}.`,
  Rejected: c => `The claim was wrong and the ${c.bond} tUSDC bond is lost.`,
  Expired: c => `Never revealed in time, so the ${c.bond} tUSDC bond is lost.`,
  Refunded: c => `Closed without a verdict. The ${c.bond} tUSDC bond went back.`,
};

function challenge(c: Challenge, now: number) {
  const { commit, reveal, finalize } = c.txs, closed = c.status in ended, inReveal = closed && finalize !== undefined && finalize === reveal;
  const stage = (name: string, ts: number | null, tx: string | undefined, todo: string) =>
    `<li${ts !== null ? "" : ' class="todo"'}>${name}<span>${ts !== null ? `<span class="num">${hms(ts)}</span>${tx ? txLink(tx, name) : ""}` : todo}</span></li>`;
  const by = c.deadlineTs === null ? "" : `<span class="num">${hms(c.deadlineTs)}</span>`;
  const left = c.deadlineTs === null ? 0 : Math.max(0, Math.round((c.deadlineTs - now) / 60));
  const waiting = c.status === "Committed" ? `${left} min left to reveal the claim.`
    : c.status === "Disputed" ? "Somebody disputed it, and the arbiter decides." : `${left} min left to dispute it.`;
  const stages = [stage("Committed", c.openedTs, commit, "")];
  if (inReveal) stages.push(stage("Revealed and upheld", c.revealedTs, reveal, ""));
  else {
    if (c.status !== "Expired") stages.push(stage("Revealed", c.revealedTs, reveal, `due by ${by}`));
    stages.push(stage(ended[c.status] ?? "Upheld", c.closedTs, finalize,
      closed ? "time not known" : c.status === "Open" ? `if undisputed by ${by}` : "not yet"));
  }
  const pay = !closed ? `${c.bond} at stake` : c.reward && c.status === "Accepted" ? `+${c.reward} tUSDC` : ended[c.status];
  return `<article class="ch${closed ? "" : " open"}"><div class="top"><h3>#${c.id} ${esc(c.kind === null ? "A sealed claim" : claims[c.kind] ?? c.kind)}</h3><span class="pay num">${pay}</span></div>
    <p class="small">${c.asset}, ${dayHm(c.openedTs)} UTC. ${closed ? verdicts[c.status](c) : `The challenger bonded ${c.bond} tUSDC. ${waiting}`}${
      inReveal ? ` The contract judged it itself, ${c.revealedTs! - c.openedTs} s after the commit. No dispute window.` : ""}</p>
    <ol class="life${inReveal ? " two" : ""}">${stages.join("")}</ol></article>`;
}

// `records` stand in while testnet has not answered even once.
export function renderChallenges(root: HTMLElement, { now, challenges: held }: Page, records: Challenge[]) {
  const { value, failed } = held, fallback = failed && !value;
  const list = [...(value?.challenges ?? (fallback ? records : []))].sort((a, b) => Number(b.id) - Number(a.id));
  const open = list.filter(c => !(c.status in ended)), upheld = list.filter(c => c.status === "Accepted").length;
  const count = !list.length ? "None filed yet."
    : `${list.length} filed so far, ${upheld === list.length ? "all" : upheld} upheld.`;
  const missing = value?.missing.length ? `<p class="small">Not complete: ${esc(value.missing.map(m => m.what).join(", "))} could not be read.</p>` : "";
  put(root, `<header><h2 id="h-ch" tabindex="-1">Challenges</h2><p>${fallback ? "From the run records, not read live." : reading(held)}</p></header>
    <p class="small">Anyone can bond tUSDC on a claim that a guard input is wrong. A right claim gets the bond back and a reward. A wrong one loses the bond.${
      value ? ` The reward pool ${held.current ? "holds" : "held"} <b class="num">${value.pool}</b> tUSDC.` : ""}</p>${missing}
    <div class="chs">${!value && !failed ? '<span class="sk" style="height:128px"></span><span class="sk" style="height:128px"></span>'
      : `${open.length || fallback ? "" : `<div class="none"><b>No open challenges</b>${count}</div>`}${list.map(c => challenge(c, now)).join("")}`}</div>`);
}

// The two pools of the Blend run on the first screen. Their answers come from its record, not from a live read.
function lendingPools() {
  const { replay } = shownRuns.find(s => s.copy.id === "blend-pool") ?? {};
  if (!replay || !isBlendReplay(replay)) return { guard: "No usable run record", naive: "has no usable run record" };
  const { pools } = replay.record as unknown as { pools: Record<"guard" | "naive", string> };
  const link = (side: "guard" | "naive") =>
    `<a href="${contractUrl(pools[side])}" target="_blank" rel="noopener">${side === "guard" ? "Our pool" : "twin"}</a> (recorded run, ${day(replay.startedAt)})`;
  const loan = (name: string) => replay.steps.find(s => s.name === name)!.facts["Loan (CETES)"];
  const asked = loan("attacker borrows CETES naive");
  return {
    guard: `${link("guard")}: refused ${asked} CETES during the halt, lent ${loan("honest borrow guard")} after it`,
    naive: `${link("naive")}: lent ${asked} CETES`,
  };
}

// The run that used a market or a call series, so an id is not taken for the market of another replay.
function runOf(kind: Consumer["name"], id: string) {
  const found = runs.find(({ run }) => {
    const ids = kind === "prediction_market" ? run?.markets : kind === "option_lite" ? run?.consumers?.optionSeries : null;
    return ids?.guard === id || ids?.naive === id;
  })?.run;
  return found && `${runCopy.find(c => c.id === found.scenario)?.name ?? found.scenario} run, ${day(Date.parse(found.startedAt) / 1000)}`;
}

function status(kind: Consumer["name"], side: ConsumerSide | null) {
  if (!side) return "could not be read";
  const { id, status: s, open } = side;
  if (!s) return `#${id}, shared by all runs: ${open ? "our account has an open position" : "our account has no open position"}`;
  const tx = chainEvents.find(e => e.event === "settled" && kind === "prediction_market" && e.market === id)?.tx;
  const run = runOf(kind, id);
  const text = s.status === "Settled" ? `settled${s.side ? ` ${s.side.toUpperCase()}` : ""} at ${s.price}` : s.status.toLowerCase();
  return `#${id}${run ? ` (${run})` : ""}: ${text}${tx ? ` ${txLink(tx, "Settlement")}` : ""}`;
}

export function renderProtocols(root: HTMLElement, { consumers: held }: Page) {
  const { value, failed } = held;
  const rows: [Consumer["name"], string, string, string, string, string][] = [
    ["prediction_market", "Prediction market", "yes or no on a price at a set time", "settles", "waits", "waits"],
    ["perp_lite", "Perp", "leveraged long or short, no end date", "opens, closes, liquidates", "closes only", "paused"],
    ["option_lite", "Call option", "at expiry, pays what the price is above its strike", "settles", "waits", "waits"],
  ];
  const cell = (kind: Consumer["name"], side: "guard" | "naive") => value ? status(kind, value.consumers.find(c => c.name === kind)?.[side] ?? null)
    : failed ? "Not available" : '<span class="sk" style="height:20px"></span>';
  const pools = lendingPools();
  const lending = `<tr><th scope="row">Lending pool<small>Blend's published code, with tUSTRY as collateral</small></th><td data-s="NORMAL">lends, repays, liquidates</td>
      <td data-s="CAUTION">as in normal, at the price returned: held near NAV, or the last normal one</td>
      <td data-s="HALT">supplying, lender withdrawals, repaying, adding collateral<small>Stopped: loans and withdrawals against tUSTRY, and liquidations. An underwater loan stays open until the halt ends.</small></td><td class="now">${pools.guard}</td></tr>`;
  put(root, `<header><h2 id="h-pr" tabindex="-1">What protocols do with it</h2><p>${reading(held)}</p></header>
    <table class="pt"><thead><tr><th scope="col">Protocol</th><th scope="col">${badge("Normal")}</th><th scope="col">${badge("Caution")}</th><th scope="col">${badge("Halt")}</th><th scope="col">Our latest market on chain</th></tr></thead><tbody>
    ${rows.map(([kind, name, what, a, b, h]) => `<tr><th scope="row">${name}<small>${what}</small></th><td data-s="NORMAL">${a}</td><td data-s="CAUTION">${b}</td><td data-s="HALT">${h}</td><td class="now">${cell(kind, "guard")}</td></tr>`).join("")}
    ${lending}
    <tr class="naive"><th scope="row">Twins without the guard<small>same contracts, reading the market feed</small></th><td data-s="NORMAL">act on the feed</td><td data-s="CAUTION">act on the feed</td><td data-s="HALT">act on the feed</td><td class="now"><small>Lending pool ${pools.naive}</small>${
      value ? rows.map(([kind, name]) => `<small>${name} ${cell(kind, "naive")}</small>`).join("") : cell("perp_lite", "naive")}</td></tr></tbody></table>`);
}

const repository = "https://github.com/0xarkstar/rwa-oracle-guard-stellar", film = "https://0xarkstar.github.io/rwa-oracle-guard-stellar/demo.mp4";

export function renderFoot(root: HTMLElement) {
  const { contracts: c, consumers } = deployment;
  const list = { Guard: c.guard, Challenge: c.challenge, "Prediction market": c.predictionMarket, Perp: consumers.perpLite, "Call option": consumers.optionLite };
  root.innerHTML = `<a href="${repository}" target="_blank" rel="noopener">Source code</a><a href="${film}" target="_blank" rel="noopener">Film, 2:30, silent</a>
    <span>Contracts on stellar.expert:</span>${Object.entries(list).map(([name, id]) =>
    `<a href="${contractUrl(id)}" target="_blank" rel="noopener">${name}</a>`).join("")}
    <span>Licences:</span><a href="./licenses.md">Bundled packages</a><a href="./fonts/Archivo-OFL.txt">Archivo</a><a href="./fonts/JetBrainsMono-OFL.txt">JetBrains Mono</a>`;
}
