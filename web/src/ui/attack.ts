import { deployment } from "../data/deployment";
import { usd } from "../data/format";
import {
  attackPrice, AttackError, checkAttack, loanFactor, parsePrice, type Attack, type AttackStep,
} from "../data/playground";
import { answerCards, asking, lesson, progressList, spoken, stepWords, waitingCards, yours, type Progress } from "./answers";
import { contractUrl, esc, put } from "./html";

const chips = [["1.004", "0.4% high"], ["1.20", "20% high"], ["10.00", "our replay"], ["107.00", "Feb 2026"]];
const near = chips[0][0], high = chips[2][0];
const percent = (share: number) => `${Math.round(share * 100)}%`;
// Both guards of the playground are set up this way, see scripts/src/playground/config.ts.
const limits = "Both guards here treat the market as always open and skip the thin-market check.";
type State =
  | { kind: "pick" }
  | { kind: "running" }
  | { kind: "answered"; attack: Attack }
  | { kind: "failed"; error: AttackError };

const pressWords: Record<Progress["step"], string> = {
  funding: "Funding", simulating: "Testing", sending: "Sending", confirming: "Sending", checking: "Checking",
};
// So long the main button ignores presses after an answer, counted from the last press.
const quietMs = 1500;

// "Try the attack". One form with one main button that stays in place and takes the focus when the field goes.
export function mountAttack(root: HTMLElement) {
  root.innerHTML = `<header><h2 id="h-try">Try the attack</h2><p>One real testnet transaction. No wallet needed.</p></header>
    <div class="tg"><form class="pick" novalidate><h3></h3>
      <fieldset class="choose"><legend class="vh">False price in USD</legend>
        <p class="hint">The token is worth ${usd(parsePrice("1"))} USD by its issuer's value.</p>
        <div class="chips">${chips.map(([price, note]) =>
          `<label><input class="vh" type="radio" name="false-price" value="${price}"><b class="num">${price}</b> ${note}</label>`).join("")}</div>
        <label class="own"><span>Or your own price, USD</span><input inputmode="decimal" autocomplete="off" placeholder="0.50" maxlength="20" aria-describedby="price-error"></label>
        <p class="wrong" id="price-error" role="alert"></p>
      </fieldset>
      <ol class="prog"></ol><p class="hint tip"></p>
      <button class="btn main"></button><button class="btn other" type="button">Pick another price</button>
      <p class="foot">Your browser makes a throwaway testnet account and signs one transaction. <a href="${contractUrl(deployment.playground.contract)}" target="_blank" rel="noopener">Our contract</a> puts your price into two mock feeds and asks three oracles. No wallet, no real money.</p>
    </form>
    <div class="res"><div class="trio"></div><div class="after"></div></div></div><p class="vh" role="status"></p>`;
  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const form = $<HTMLFormElement>("form"), own = $<HTMLInputElement>(".own input"), wrong = $(".wrong");
  const main = $<HTMLButtonElement>(".main"), radios = [...root.querySelectorAll<HTMLInputElement>('[type="radio"]')];
  let state: State = { kind: "pick" }, price = high, progress: Progress | undefined, started = 0, sentAt = 0, timer = 0, quietUntil = 0;

  const typed = () => {
    try { return usd(parsePrice(price)); } catch { return null; }
  };
  function tick() {
    const now = performance.now();
    if (state.kind === "running" && progress) {
      if (progress.step === "funding") progress.funding = (now - started) / 1000;
      else progress.sending = (now - sentAt) / 1000;
      main.textContent = `${pressWords[progress.step]}, ${Math.floor((now - started) / 1000)} s`;
    }
    put($(".prog"), progress ? progressList(progress) : "");
  }
  function draw() {
    const { kind } = state, picking = kind === "pick", running = kind === "running";
    const pending = state.kind === "failed" && state.error.pending;
    form.dataset.kind = kind;
    $(".choose").hidden = !picking;
    $(".foot").hidden = !picking;
    $(".prog").hidden = picking;
    $(".other").hidden = kind !== "failed";
    $("h3").innerHTML = picking ? "Pick a false price" : `Your false price: <span class="num">${state.kind === "answered" ? state.attack.attackPrice : typed()}</span>`;
    const shown = state.kind === "answered" ? state.attack : null, halted = shown?.guardWithNav.state === "Halt";
    $(".tip").innerHTML = shown ? `<b>Next, try ${halted ? near : high}.</b> ${halted ? "It is close to the issuer's value." : "It is far from the issuer's value."}` : "";
    main.setAttribute("aria-disabled", String(running));
    if (running) main.setAttribute("aria-label", "In progress");
    else main.removeAttribute("aria-label");
    main.textContent = picking ? `Send ${typed() ?? "your price"} to both feeds` : shown ? "Try another price" : pending ? "Check again" : "Try again";
    put($(".trio"), shown ? answerCards(shown) : running ? waitingCards() : asking(progress?.hash ? "No answer" : "Not asked yet"));
    // A refused or expired transaction is not on the explorer.
    const sent = state.kind !== "failed" || ["timeout", "failed"].includes(state.error.problem);
    const after = $(".after"), tx = progress?.hash && sent ? yours(progress.hash) : "";
    after.classList.toggle("err", kind === "failed");
    put(after, state.kind === "failed"
      ? `<p>${esc(state.error.message)}${tx && ` Your transaction: ${tx}.`}${pending ? " Checking again sends nothing new." : ""}</p><a class="btn" href="#replay">See a recorded run</a>`
      : shown ? `<p><b>${lesson(shown)}</b> All three answers come from your own transaction: ${tx}</p><p class="small">The pools of our recorded run lend at most ${percent(shown.collateralFactor * loanFactor)} of the value at that price: ${percent(shown.collateralFactor)} for the collateral, times ${percent(loanFactor)} for the loan. The amounts in the transaction count only the first ${percent(shown.collateralFactor)}. No pool is involved here. ${limits}</p>`
      : running ? `<p><b>Usually 10 to 20 seconds.</b> ${tx ? `Your transaction: ${tx}` : "You can keep reading. The answer appears here."}</p>`
      : `<p>The answers say what a pool would lend. No pool is involved here. ${limits}</p>`);
    tick();
  }
  const announce = (text: string) => { $('[role="status"]').textContent = text; };

  async function run(work: () => Promise<Attack>) {
    state = { kind: "running" };
    started = performance.now();
    draw();
    clearInterval(timer);
    timer = window.setInterval(tick, 250);
    try {
      const attack = await work();
      tick();
      progress = { ...progress!, end: "done" };
      state = { kind: "answered", attack };
      quietUntil = performance.now() + quietMs;
      announce(spoken(attack));
    } catch (error) {
      tick();
      progress = { ...progress!, end: "failed" };
      state = { kind: "failed", error: error instanceof AttackError ? error : new AttackError("network", "Something went wrong on this page. Try again.") };
      announce(state.error.message);
    }
    clearInterval(timer);
    draw();
  }
  function send() {
    if ($(".choose").contains(document.activeElement)) main.focus({ preventScroll: true });
    progress = { step: "funding", end: "running", funding: 0, sending: 0 };
    void run(() => attackPrice(price, (step: AttackStep, hash?: string) => {
      tick();
      if (step !== "funding" && progress!.step === "funding") sentAt = performance.now();
      progress = { ...progress!, step, hash };
      announce(stepWords[step]);
      draw();
    }));
  }
  function pick(next: string) {
    price = next;
    progress = undefined;
    state = { kind: "pick" };
    own.value = radios.some(r => r.value === next) ? "" : next;
    choose();
    draw();
    (radios.find(r => r.checked) ?? own).focus();
  }
  // A chosen chip or an own price, never both.
  function choose() {
    radios.forEach(r => { r.checked = r.value === price; });
    wrong.textContent = "";
    own.removeAttribute("aria-invalid");
  }

  root.addEventListener("input", e => {
    const field = e.target as HTMLInputElement;
    price = field.value;
    if (field !== own) own.value = "";
    choose();
    draw();
  });
  // The second click of a double click and a held Enter key must not send what the first one only opened.
  form.addEventListener("keydown", e => { if (e.repeat && e.key === "Enter") e.preventDefault(); });
  main.addEventListener("click", e => { if (e.detail > 1) e.preventDefault(); });
  form.addEventListener("submit", e => {
    e.preventDefault();
    if (state.kind === "running") return;
    if (state.kind === "answered") {
      // Somebody who kept pressing while it ran must not wipe the answer or send again.
      if (performance.now() >= quietUntil) return pick(state.attack.guardWithNav.state === "Halt" ? near : high);
      quietUntil = performance.now() + quietMs;
      return;
    }
    const pending = state.kind === "failed" ? state.error.pending : undefined;
    if (pending) {
      progress = { ...progress!, step: "checking", end: "running" };
      sentAt = performance.now();
      return void run(() => checkAttack(pending));
    }
    try {
      parsePrice(price);
    } catch (error) {
      wrong.textContent = (error as Error).message;
      own.setAttribute("aria-invalid", "true");
      return own.focus();
    }
    send();
  });
  $(".other").addEventListener("click", () => pick(price));
  choose();
  draw();
}
