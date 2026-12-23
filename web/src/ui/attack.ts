import { attack, checkAttack, pools, requestFor, storyOf, type Board, type Desk, type Story, type Try } from "../data/desk";
import { maxPriceUsd, parsePrice, TestnetError, told, type SendStep } from "../data/visitor";
import { answerCells, heads, names, recordedCells, spoken, waitingCells, type Cells } from "./tries";
import { afterFall, depth, draw, four, percent, quiet, texts, whole, worth } from "./words";
import { esc } from "./html";

// What a visitor can stage, with the prices offered for it.
const stories: Record<Story, { word: string; legend: string; chips: string[]; usual: string; go: string; next: string }> = {
  high: { word: "False high price", legend: "False price", chips: ["1.10", "10.00", "107.00"], usual: "107.00", go: "Try to drain the pools", next: "Now let the market really fall" },
  fall: { word: "Real fall, not published yet", legend: "New market price", chips: ["0.80", "0.50"], usual: "0.50", go: "Borrow at the old value", next: "Now fake a high price" },
};
const other: Record<Story, Story> = { high: "fall", fall: "high" };
// How far a chip is from the published value. 107 is the price of the attack of February 2026.
function note(chip: string, value: bigint | undefined) {
  if (chip === "107.00") return "2026 attack";
  if (!value) return "";
  const times = Number(parsePrice(chip)) / Number(value);
  if (times < 1) return times > 0.4 && times < 0.6 ? "half" : `${percent(times - 1)} low`;
  return times >= 2 ? `${Math.floor(times)}× real` : `${percent(times - 1)} high`;
}
const usable = (text: string) => {
  try { return parsePrice(text); } catch { return null; }
};
const steps: [string, string][] = [["Make a throwaway account", "The test network funds it."], ["Test the request", "Nothing is sent yet."], ["Send one transaction", "Usually 5 to 10 seconds."]];
const stepOf: Record<SendStep, number> = { funding: 0, simulating: 1, sending: 2, confirming: 2 };
const ledger = (hash: string, text: string) => `<a href="https://horizon.stellar.org/transactions/${hash}" target="_blank" rel="noopener">${text}</a>`;
// Amounts and times: README.md and docs/evidence.md.
const lead = `<h1 class="lead" id="h-attack">One false price cost a Stellar lending pool about $10 million</h1>
  <p class="claim">Would your pool survive the same price? Try it on these three.</p>
  <p class="leadsub">On 22 February 2026 ${ledger("60fe039e96e88402d175c8de68e80651874ab125880dd384a1636914ba95bef1", "one trade of 0.05 USTRY")}, a US treasury token, set its price near $107. Twelve minutes later the YieldBlox pool lent ${
    ledger("ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff", "1,000,197 USDC")} against it, then ${ledger("3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657", "61.2 million XLM")}. BlockSec attributes the loss to <a href="https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain" target="_blank" rel="noopener">the pool's oracle configuration</a>, not Blend's core contracts.</p>
  <p class="mock"><b>Here: Stellar's test network, demo tokens.</b> The pools are ours. They run Blend's published code but are not Blend's pools.</p>`;

// "Attack": the incident, then a band with one form across the table of the three pools. `tries` are the recorded ones, at most one of each story.
// `proven` is whether the records show that each single price fails once and the comparing pool survives both stories.
export function mountAttack(root: HTMLElement, d: Desk | null, tries: Try[], proven: boolean, reload: () => void) {
  const row = (label: string, id: string, className = "") => `<div role="row" class="row"><div role="rowheader" class="lb ${className}">${label}</div>${
    pools.map(pool => `<div role="cell" class="${className}" data-cell="${id}" data-pool="${pool}"></div>`).join("")}</div>`;
  root.innerHTML = `${lead}<p class="leadsub" id="attack-sub"></p>
    <div class="mx desk" role="table" aria-label="Three pools, the same request">
      <div role="row" class="row"><div role="columnheader" class="lb"><span class="vh">Pool</span></div>${pools.map(pool => `<div role="columnheader" class="hd same"><h3>${names[pool]}</h3><p>${heads[pool]}</p></div>`).join("")}</div>
      <div role="row" class="row"><div role="rowheader" class="lb bd">Your attack</div><div role="cell" aria-colspan="3" class="band wide"></div></div>
      ${d ? `${tries.length ? '<div role="row" class="row" data-before><div role="rowheader" class="lb rq">Your result</div><div role="cell" aria-colspan="3" class="yours wide"><b></b> Press the button and the answer at your price takes the place of the earlier tries below.</div></div>' : ""}
      ${tries.map(recordedCells).map(({ happened, tones, cells }) => `<div role="row" class="row" data-before><div role="rowheader" class="lb rq">Recorded earlier</div><div role="cell" aria-colspan="3" class="which wide">${happened}</div></div>
      <div role="row" class="row" data-before><div role="rowheader" class="lb ft">What the pool did</div>${cells.map((cell, i) => `<div role="cell" class="${tones[i]} rec">${cell}</div>`).join("")}</div>`).join("")}
      <div role="row" class="row"><div role="rowheader" class="lb rq">What happened</div><div role="cell" aria-colspan="3" class="which wide" id="happened"></div></div>
      ${row("What the pool read", "reads", "rd")}${row("Price it used", "price", "pr")}${row("dUSD during the try,<br>1% per square", "rest", "ft")}` : ""}</div>
    ${d ? '<div class="act"><p id="after"></p><div class="go"></div></div><p class="fools"></p>' : ""}<p class="vh" role="status"></p>`;
  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const band = $(".band"), sub = $("#attack-sub");
  const same = "They differ only in the price they trust.";
  if (!d) {
    sub.textContent = `Three pools with the same code and settings. ${same}`;
    band.innerHTML = '<p class="say"><b>Not available yet</b>The three pools are not deployed on testnet yet. The recorded run below shows an earlier attack.</p>';
    return () => {};
  }

  type Mode = { kind: "pick"; problem?: string } | { kind: "running" } | { kind: "down"; asked: boolean } | { kind: "late"; error: TestnetError };
  const recorded = tries.find(t => t.outcome.story === "high") ?? null;
  let mode: Mode = { kind: "pick" }, story: Story = "high", price = stories.high.usual, mine: Try | null = null, pressed = false, board: Board | null = null;
  let step = 0, hash: string | undefined, started = 0, took: number[] = [], timer = 0, rested = 0;
  const calm = quiet(() => root.querySelectorAll(".btn")), main = ".band .btn";

  const paused = tries.some(t => t.outcome.story === "fall" && !t.outcome.honestLoan.paid);
  const both = `<b>Either price alone fails once: the market price when it is false, the published value when it is old. The pool that compares both refused both times.</b> ${
    paused ? 'After the fall it had no price, so an honest loan had to wait too. <a href="#cost">What that costs</a>. ' : ""}`;
  const cash = () => board?.cash ?? recorded?.cash ?? null;
  const value = () => board?.value.price ?? recorded?.outcome.value.price;
  function request() {
    const amount = usable(price);
    if (!board || !amount) return "";
    const { asked, capped } = requestFor(board, amount), { max_util } = board.loan.config;
    const real = board.market.price > board.value.price ? board.market.price : board.value.price, against = `Each pool is asked for <b>${whole(asked)} dUSD against ${whole(board.deskCollateral)} dUSTRY</b>`;
    if (storyOf(amount, board.value.price) === "fall") return `${against}, then worth ${whole(worth(board.deskCollateral, amount))}. That is the most the old value allows.`;
    return `${against}, really worth ${whole(worth(board.deskCollateral, board.market.price))}.${
      capped ? ` That is ${Math.round(max_util / 1e5)}% of the pool, the most it may lend.` : amount <= real ? " That is just above what the real prices allow." : " That is the most this price allows."}`;
  }
  // What is wrong with the chosen price, if anything.
  function wrong() {
    const amount = usable(price), real = value();
    if (!amount) return `Pick a price above 0, up to ${maxPriceUsd.toLocaleString("en-US")}.`;
    if (!real || storyOf(amount, real) === story) return "";
    return `${story === "high" ? "A false high price is above" : "After a fall the price is below"} the published value, ${four(real)}.`;
  }
  function bandHtml() {
    if (mode.kind === "running") {
      return `<form><ol class="prog">${steps.map(([title, about], i) => `<li class="${i < step ? "done" : i === step ? "now" : "todo"}"${i === step ? ' aria-current="step"' : ""}><span>${title}<small>${about}</small></span><span class="num">${i < step ? `${took[i] ?? 0} s` : ""}</span></li>`).join("")}</ol>
        <button class="btn main" type="submit" aria-disabled="true"><span>Step ${step + 1} of 3, <span id="secs">0</span> s</span></button><p class="ask2">You can keep reading. The answer appears below.</p></form>`;
    }
    if (mode.kind !== "pick") {
      const down = mode.kind === "down";
      return `<form><p class="say"><b>${down ? texts.down : texts.late}</b>${down ? `${texts.nothing}${recorded ? ` ${texts.recorded}` : ""}` : "Your transaction may still go through. Checking again sends nothing new."}</p><button class="btn main" type="submit">${down ? "Try again" : "Check again"}</button></form>`;
    }
    const { chips, legend, go } = stories[story], own = !chips.includes(price);
    return `<form novalidate><fieldset class="what"><legend>What goes wrong?</legend><div class="chips">${Object.entries(stories).map(([key, { word }]) =>
      `<label><input class="vh" type="radio" name="lie" value="${key}"${key === story ? " checked" : ""}>${word}</label>`).join("")}</div></fieldset>
      <fieldset class="much"><legend>${legend}</legend><div class="chips" style="--chips:${chips.length}">${chips.map(chip =>
      `<label><input class="vh" type="radio" name="fp" value="${chip}"${chip === price ? " checked" : ""}><b class="num">${chip}</b> <span data-note="${chip}"></span></label>`).join("")}
      <label class="own"><span>Your own</span><input inputmode="decimal" autocomplete="off" maxlength="20" placeholder="${story === "high" ? "2.00" : "1.00"}" value="${own ? esc(price) : ""}" aria-describedby="fp-error"></label></div></fieldset>
      <button class="btn main" type="submit">${go}</button>
      <p class="wrong" id="fp-error" role="alert">${esc(mode.problem)}</p><p class="ask2" id="ask"></p></form>`;
  }
  const drawBand = () => { draw(band, bandHtml(), ".btn"); calm.show(); numbers(); };
  // What depends on testnet changes without drawing the form again, so nobody loses what they typed.
  function numbers() {
    if (mode.kind !== "pick") return;
    band.querySelectorAll<HTMLElement>("[data-note]").forEach(e => { e.textContent = note(e.dataset.note!, value()); });
    const bad = price ? wrong() : "", error = $("#fp-error"), own = $(".own input");
    if (bad) error.textContent = bad;
    error.hidden = !error.textContent;
    if (bad) own.setAttribute("aria-invalid", "true");
    else own.removeAttribute("aria-invalid");
    draw($("#ask"), bad ? "" : request());
    $("#ask").hidden = !!bad || !request();
  }
  function table(fresh = false) {
    const waits = mode.kind === "running" || mode.kind === "late", before = !waits && !mine && tries.length > 0;
    const cells: Cells | null = waits ? waitingCells({ story, price: parsePrice(price), hash, late: mode.kind === "late", board, cash: cash() })
      : mine && answerCells(mine, true, cash(), board);
    // Until there is an own try, both recorded ones stand in its place.
    root.querySelectorAll<HTMLElement>(".mx > .row").forEach((r, i) => { if (i > 1) r.hidden = before !== r.hasAttribute("data-before"); });
    $(".mx").classList.toggle("fresh", fresh);
    draw($("#happened"), cells?.happened ?? "<b>No try yet</b>");
    for (const id of ["reads", "price", "rest"] as const) {
      root.querySelectorAll<HTMLElement>(`[data-cell="${id}"]`).forEach((cell, i) => {
        cell.className = `${cells?.tones[i] ?? "plainly"} ${{ reads: "rd", price: "pr", rest: "ft" }[id]}`;
        draw(cell, !cells ? "" : id === "price" ? `<div class="got">${cells.price[i]}</div>` : cells[id][i]);
      });
    }
    if (before) $(".yours b").textContent = pressed ? "No answer to your last try." : "None yet.";
    draw($("#after"), `${cells?.after ? cells.after + " " : before && proven ? both : ""}${texts.restored}`);
    draw($(".go"), mine && !waits ? `<button class="btn" type="button" id="next">${stories[mine.outcome.story].next}</button>` : "");
    calm.show();
    draw($(".fools"), afterFall.stillFools(board));
    const size = cash();
    sub.textContent = `Three pools with the same code and settings${size ? `, ${depth(size)}` : ""}. ${same} Choose what goes wrong and see which pool pays out.`;
  }
  // After a press the answer must be on the screen, and the band stays with it. Nothing moves when it already is.
  function show() {
    const top = band.getBoundingClientRect().top - document.querySelector<HTMLElement>(".topbar")!.offsetHeight - 8;
    const below = $(".mx").getBoundingClientRect().bottom - innerHeight + 8, by = top < 0 ? top : below > 0 ? Math.min(top, below) : 0;
    rested = scrollY + by;
    if (by) scrollBy({ top: by, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  const announce = (text: string) => { $(':scope > [role="status"]').textContent = text; };
  const seconds = () => Math.floor((performance.now() - started) / 1000);
  function tick() {
    const secs = band.querySelector("#secs");
    if (secs) secs.textContent = String(seconds());
  }

  async function run(work: () => Promise<Try>, from: number) {
    mode = { kind: "running" };
    pressed = true;
    [step, mine, started] = [from, null, performance.now()];
    drawBand();
    table();
    show();
    timer = window.setInterval(tick, 250);
    try {
      mine = await work();
      mode = { kind: "pick" };
      announce(spoken(mine.outcome));
    } catch (error) {
      const known = told(error), message = known.problem !== "unrestored" ? known.message
        // The contract does not say why it could not take the price back. Our copies tell only these two.
        : board?.stale === "market" ? texts.tooOld : board && board.price !== null ? texts.tooClose : known.message;
      mode = known.pending ? { kind: "late", error: known } : known.problem === "network" && !hash && !known.hash ? { kind: "down", asked: true } : { kind: "pick", problem: message };
      announce(mode.kind === "down" ? texts.down : message);
    }
    clearInterval(timer);
    calm.start();
    drawBand();
    table(!!mine);
    // The answer is a little taller than the waiting rows. Not when the visitor scrolled away.
    if (Math.abs(scrollY - rested) < 4) show();
  }
  function send() {
    [hash, took] = [undefined, []];
    announce("Sending your try.");
    void run(() => attack(d!, price, (at, sent) => {
      hash = sent;
      const to = stepOf[at];
      if (to !== step) {
        for (let i = step; i < to; i++) took[i] = seconds();
        [step, started] = [to, performance.now()];
        drawBand();
      }
      table();
    }), 0);
  }

  root.addEventListener("submit", e => {
    e.preventDefault();
    if (mode.kind === "running" || calm.pressed()) return;
    if (mode.kind === "late") {
      const { pending } = mode.error;
      return void run(() => checkAttack(pending!), 2);
    }
    if (mode.kind === "down" && !mode.asked) return reload();
    const bad = wrong();
    if (bad) {
      const own = $(".own input");
      $("#fp-error").textContent = bad;
      $("#fp-error").hidden = false;
      own.setAttribute("aria-invalid", "true");
      return own.focus();
    }
    send();
  });
  root.addEventListener("keydown", e => { if (e.repeat && e.key === "Enter") e.preventDefault(); });
  root.addEventListener("input", e => {
    const field = e.target as HTMLInputElement;
    if (field.name === "lie") {
      story = field.value as Story;
      price = stories[story].usual;
      mode = { kind: "pick" };
      // The prices change with the story, so the form is drawn again. The focus stays on the choice.
      draw(band, bandHtml(), "[name=lie]:checked");
      calm.show();
    } else {
      price = field.value;
      if (field.type === "radio") $<HTMLInputElement>(".own input").value = "";
      else root.querySelectorAll<HTMLInputElement>("[name=fp]").forEach(r => { r.checked = false; });
    }
    $("#fp-error").textContent = "";
    numbers();
  });
  root.addEventListener("click", e => {
    if ((e.target as HTMLElement).id !== "next" || mode.kind === "running" || calm.pressed()) return;
    story = other[mine!.outcome.story];
    price = stories[story].usual;
    mode = { kind: "pick" };
    drawBand();
    send();
    $(main).focus({ preventScroll: true });
  });

  drawBand();
  table();
  return (now: Board | null, failed: boolean) => {
    const { kind } = mode;
    board = now;
    if (failed && mode.kind === "pick" && !board && !mode.problem) mode = { kind: "down", asked: false };
    else if (!failed && mode.kind === "down" && !mode.asked) mode = { kind: "pick" };
    if (mode.kind === "running") return;
    if (mode.kind === kind) numbers();
    else drawBand();
    table();
  };
}
