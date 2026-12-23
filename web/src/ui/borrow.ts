import { causeOf, doubts, interest, lendShare, limitAt, type Board, type Desk, type Try } from "../data/desk";
import { borrow, borrowed, checkLoan, claimed, debtOpen, readPosition, Refused, repay, returned, type LoanStep, type Position, type Visit } from "../data/loan";
import { TestnetError, told } from "../data/visitor";
import { esc, replayConditions, txLink } from "./html";
import { say } from "./reasons";
import { afterFall, basisOf, cents, draw, four, gap, long, percent, quiet, texts, whole, worth, type Basis } from "./words";
import { span } from "../data/format";

const accountLink = (id: string) => `<a class="tx num" href="https://stellar.expert/explorer/testnet/account/${id}" target="_blank" rel="noopener" aria-label="Your account on stellar.expert">${id.slice(0, 4)}…${id.slice(-4)}</a>`;
const button = (act: string, text: string) => `<button class="btn main" type="button" data-act="${act}">${text}</button>`;
const rows = (list: [string, string][]) => `<dl class="deal">${list.map(([name, text]) => `<div><dt>${name}</dt><dd>${text}</dd></div>`).join("")}</dl>`;
const number = (name: string, big: string, small: string, className = "") => `<div${className && ` class="${className}"`}><dt>${name}</dt><dd>${big}${small}</dd></div>`;
const copyName = { market: "market price", value: "published value" };
const dUSTRY = `${whole(claimed)} dUSTRY`, dUSD = `${whole(borrowed)} dUSD`;

type State =
  // `note` tells what became of a step before the loan.
  | { kind: "none"; note?: string }
  | { kind: "open" | "repaying" | "repaid" }
  | { kind: "checking"; of: "loan" | "repay" }
  | { kind: "waiting"; step: number }
  | { kind: "refused"; code: number | null }
  | { kind: "down"; asked: boolean }
  // "unsure": the repayment went wrong, and testnet does not tell whether the loan is still open.
  | { kind: "late" | "failed" | "unsure"; error: TestnetError; of: "loan" | "repay" };
// What was sent, by its step: the sentence while it has no answer, and the name of its link.
const early = (what: string) => `The transaction that ${what} has no answer yet. No loan was sent.`;
const sent: Record<NonNullable<Visit["pending"]>["step"], [string, string]> = {
  trust: [early("lets your account hold dUSTRY and dUSD"), "Permission to hold the tokens"], claim: [early(`gives you ${dUSTRY}`), `Your ${dUSTRY}`],
  sync: [early("copies the latest prices"), "Copy of the prices"], loan: ["Your loan may still go through.", "Your loan"], repay: ["Your repayment may still go through.", "Your repayment"],
};
const stepOf: Record<LoanStep, number> = { account: 0, collateral: 1, loan: 2, repay: 0 };

export function mountBorrow(root: HTMLElement, d: Desk | null, recorded: Try | null, reload: () => Promise<void>) {
  const cost = `<div class="cost" id="cost"><p><b>What this safety costs:</b> <span></span></p><p class="days">Replayed on USTRY's real prices from 1 Dec 2025 to 22 Dec 2026, these rules would have left borrowers without a price twice, 65 minutes in total, counted every five minutes. That holds for copies that keep the last price, as in this demo. With Reflector read directly it is 31 times and 295 minutes. No fall in that time was large enough to test the wait. <a href="${replayConditions}" target="_blank" rel="noopener">Conditions</a></p></div>`;
  root.innerHTML = `<h2 class="lead" id="h-borrow">An honest loan from the pool that compares</h2>
    <p class="leadsub">Leave dUSTRY, our demo copy of a token for US government debt, and borrow demo dollars (dUSD). The pool ${afterFall.lead}, so <a href="#attack">one price pushed up does not empty it</a>. No wallet needed.</p>
    ${d ? `<div class="tg"><div class="pick"></div><div class="pos"></div>${cost}</div>`
      : '<div class="after" id="unavailable"><p><b>Not available yet.</b> The pool for this loan is not deployed on testnet yet. The recorded run and the live guard below need nothing from it.</p></div>' + cost}<p class="vh" role="status"></p>`;
  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const costs = $(".cost span");
  costs.textContent = afterFall.cost(null);
  if (!d) return () => {};

  const visit: Visit = {}, calm = quiet(() => root.querySelectorAll(".pick .btn")), known = recorded && basisOf(recorded.outcome);
  let state: State = { kind: "none" }, board: Board | null = null, position: Position | null = null, back: bigint | null = null, took: number[] = [], started = 0;

  const basis = (): Basis | null => board ? { market: board.market.price, value: board.value.price, price: board.price, share: lendShare(board) } : known;
  // Why the pool has no price now.
  const cause = () => board && (board.stale ? "stale" : causeOf(board.price, board.guard, board.market.price < board.value.price));
  function failedStep({ problem, message }: TestnetError) {
    if (!visit.visitor) return `Your throwaway account is not ready, so no loan was sent. ${esc(message)}`;
    if (!visit.trusted) return esc(message);
    return `Your account was made${visit.claimed ? ` and has ${dUSTRY}` : ""}, but ${problem === "network" ? "testnet gave no usable answer before there was a loan" : "the loan failed"}. Trying again uses the same account.`;
  }

  function left() {
    const b = basis(), price = b && (b.price ?? (b.market < b.value ? b.market : b.value));
    const deal = rows([["We give you", dUSTRY], ["You leave it as collateral", price ? `worth ${cents(worth(claimed, price))}` : "…"],
      ["You borrow", `${cents(borrowed)} dUSD`], ["Interest", board ? `${(interest(board.loan) * 100).toFixed(1)}% a year` : "…"]]);
    // Read before a visitor presses, because an old copy means a refusal.
    const age = board ? `<p class="copied">${board.stale ? `<b>Our copy of the ${copyName[board.stale]} is too old, so this pool refuses loans until the next one.</b> Repaying and the attacks above still work. ` : ""}Our copies: market price ${
      span(board.now - board.market.timestamp)} old, published value ${span(board.now - board.value.timestamp)} old. They count for ${long(board.marketAgeSecs)} and ${long(board.valueAgeSecs)}.</p>` : "";
    const head = (text: string, about: string) => `<h3 class="no">${text}</h3><p class="stop">${about}</p>`;
    switch (state.kind) {
      case "none": return `<h3>A loan of ${whole(borrowed)} demo dollars</h3>${state.note ? `<p class="stop">${state.note}</p>` : ""}${deal}${age}${button("lend", `Borrow ${dUSD}`)}<p class="foot">Your browser makes a throwaway account. It lives in this tab only.</p>`;
      case "waiting": {
        const { step } = state, list = ["Make a throwaway account", visit.claimed && step < 2 ? "Copy the latest prices" : `Get ${dUSTRY} from us`, `Borrow ${dUSD}`];
        return `<h3>Borrowing ${dUSD}</h3><ol class="prog">${list.map((title, i) => `<li class="${i < step ? "done" : i === step ? "now" : "todo"}"${i === step ? ' aria-current="step"' : ""}><span>${title}</span><span class="num">${i < step ? `${took[i] ?? 0} s` : ""}</span></li>`).join("")}</ol>
          <button class="btn main" type="button" aria-disabled="true">Step ${step + 1} of 3</button><p class="foot">Usually 15 to 25 seconds.</p>`;
      }
      case "open": return `<h3>You borrowed ${cents(borrowed)} dUSD</h3>${rows([["Loan", txLink(visit.loan!, "Your loan")], ["Your account", accountLink(visit.visitor!.key.publicKey())]])}${
        button("repay", "Repay, get dUSTRY back")}<p class="foot">If you close this tab, the loan stays open on testnet. Nobody loses real money.</p>`;
      case "repaying": return `<h3>Repaying ${dUSD}</h3><ol class="prog"><li class="now" aria-current="step"><span>Repay, get dUSTRY back</span><span class="num"></span></li></ol>
        <button class="btn main" type="button" aria-disabled="true">Repaying</button><p class="foot">Usually 5 to 10 seconds.</p>`;
      case "checking": return `<h3>Asking testnet again</h3><button class="btn main" type="button" aria-disabled="true">Checking</button><p class="foot">Nothing new is sent.</p>`;
      case "repaid": {
        const paidBy: [string, string][] = visit.repaid ? [["Repayment", txLink(visit.repaid, "Your repayment")]] : [], own: [string, string][] = back === null ? [] : [["Back in your account", `${cents(back).replace(/\.00$/, "")} dUSTRY`]];
        return `<h3>${visit.repaid ? "Loan repaid" : "The pool has no debt of yours"}</h3>${rows([...paidBy, ...own])}${button("lend", "Borrow again")}<p class="foot">${back === null ? "Your account could not be read afterwards." : "You owe nothing."}</p>`;
      }
      case "refused": {
        const why = cause(), about = state.code ? `It gave Blend's error ${state.code}.` : why === "stale" ? `Our copy of the ${copyName[board!.stale!]} is too old.` : why === "fall" ? afterFall.refused : why === "earlier" ? `${afterFall.remembered}.`
          : why ? "Its oracle gave no price." : "It gave no reason.";
        return `${head("The pool refused the loan", `${about} Nothing was borrowed.`)}${deal}${button("lend", "Try again")}`;
      }
      case "down": return `${head(texts.down, `${texts.nothing}${recorded ? ` ${texts.recorded}` : ""}`)}${button(state.asked ? "lend" : "reload", "Try again")}`;
      case "late": {
        const { step, hash } = visit.pending!, [text, name] = sent[step];
        return `${head(texts.late, `${text} Checking again sends nothing new. ${txLink(hash, name)}`)}${button("check", "Check again")}`;
      }
      case "unsure": return `${head("The repayment has not been confirmed", `Testnet cannot be read now, so this page does not know whether your loan is still open. Checking again sends nothing new. ${txLink(state.error.hash ?? "", "Your repayment")}`)}${button("check", "Check again")}`;
      case "failed": {
        const { error, of } = state, link = error.problem === "failed" ? ` ${txLink(error.hash ?? "", of === "loan" ? "Failed transaction" : "Failed repayment")}` : "";
        return of === "loan" ? `${head("The loan did not go through", failedStep(error) + link)}${button("lend", visit.claimed ? "Try the loan again" : "Try again")}`
          : `${head("The repayment did not go through", `${esc(error.message)} Your loan is still open.${link}`)}${button("repay", "Repay again")}`;
      }
    }
  }

  const live = () => state.kind === "open" || state.kind === "repaying" || ("of" in state && state.of === "repay");
  function halted(b: Board): [string, string] {
    const why = cause();
    if (why === "stale") {
      const old = b.stale!, [copy, limit] = old === "market" ? [b.market, b.marketAgeSecs] : [b.value, b.valueAgeSecs];
      return ["No fresh price, no loan", `<dl class="three-n">${number(`Our copy of the ${copyName[old]}`, `<b class="num">${span(b.now - copy.timestamp)}</b>`, "old")}${
        number("Limit", `<b class="num">${span(limit)}</b>`, "older than this counts as no price")}${number("Price for loans", '<b class="num far">none</b>', "until the next copy")}</dl>
        <p class="txt"><b>Nothing is lent, not even to an honest borrower.</b> New loans start again with the next copy. Repaying and the attacks above still work. <a href="#prices">See the real prices</a></p>`];
    }
    const off = gap(b.market.price, b.value.price);
    const [title, text] = why === "fall" ? [afterFall.title, afterFall.text(b)] : why === "earlier" ? [afterFall.remembered, afterFall.settling(b)]
      : ["The pool has no price now", `<b>Nothing is lent, not even to an honest borrower.</b> ${esc(say(doubts(b.guard)).join(" "))}`];
    return [title, `<dl class="three-n">${number("Market price", `<b class="num">${four(b.market.price)}</b>`, "what the market says")}${number("Published value", `<b class="num">${four(b.value.price)}</b>`, "what it is said to be worth")}${
      number("Gap", `<b class="num far">${percent(off)}</b>`, `${off < 0 ? "below" : "above"} the published value`)}</dl><p class="txt">${text}</p>`];
  }
  function right(): [className: string, html: string] {
    const b = basis(), own = live();
    if (board && board.price === null && !own) {
      const [title, body] = halted(board);
      return ["no", `<h3>${title}</h3>${body}`];
    }
    const title = own ? state.kind === "open" || state.kind === "failed" ? "Your loan now" : "Your loan when last read" : state.kind === "repaid" ? "The next loan would look like this" : state.kind === "waiting" ? "Your loan, in a moment" : state.kind === "down" && !board ? "With the prices of the recorded try" : "Your loan will look like this";
    const collateral = own ? position?.collateral : claimed, debt = own ? position?.debt : borrowed;
    // The prices of the recorded try say nothing about a loan of now.
    if (!b || (own && !board) || collateral === undefined || debt === undefined) {
      return [own ? "live" : "plan", `<h3>${title}</h3><p class="txt">${own ? "Reading your loan from testnet." : "Reading the prices from testnet."}</p>`];
    }
    // Without a price nothing can be sold. The lower of the two still says what the collateral is worth.
    const price = b.price ?? (b.market < b.value ? b.market : b.value), value = worth(collateral, price);
    const limit = board ? limitAt(board, collateral, price) : BigInt(Math.floor(Number(value) * b.share)), health = Number(limit) / Number(debt);
    // Rounded down, so that the page never shows more room than there is.
    const down = (n: number) => (Math.floor(n * 100 + 1e-6) / 100).toFixed(2), most = cents(limit / 100_000n * 100_000n);
    const drop = Math.max(0, Math.floor((1 - 1 / health) * 100)), amount = cents(collateral).replace(/\.00$/, "");
    return [own ? "live" : "plan", `<h3>${title}</h3>
      <dl class="three-n">${number("Collateral", `<b class="num">${amount}<span class="unit">dUSTRY</span></b>`, `worth ${cents(value)}`, "twice")}${
        number("Loan", `<b class="num">${cents(debt)}<span class="unit">dUSD</span></b>`, `limit ${most}`, "twice")}${
        number("Health", `<b class="num">${down(health)}</b>`, b.price === null ? "no price now, so nothing can be sold" : "below 1.00 your collateral may be sold")}</dl>
      <div class="bar" role="img" aria-label="Loan ${cents(debt)} of a limit of ${most}, collateral worth ${cents(value)}"><span class="fill" style="width:${Math.min(100, Number(debt) / Number(value) * 100)}%">Loan ${cents(debt)}</span><span class="lim" style="left:${b.share * 100}%"><span>Limit ${most}</span></span></div><p class="scale-end">Collateral ${cents(value)}</p>
      <p class="txt"><b>The limit is ${Math.round(b.share * 100)}% of what the collateral is worth.</b> If both prices fall together, dUSTRY can lose ${drop}% before you reach it.</p>`];
  }
  function show() {
    draw($(".pick"), left(), ".btn");
    calm.show();
    const [className, html] = right();
    $(".pos").className = `pos ${className}`;
    draw($(".pos"), html);
    costs.textContent = afterFall.cost(board);
  }
  const announce = (text: string) => { $(':scope > [role="status"]').textContent = text; };
  const look = async () => {
    if (!visit.loan || visit.repaid || !board) return;
    const { loan } = visit, found = await readPosition(d!, visit, board).catch(() => null);
    if (found && visit.loan === loan && !visit.repaid) position = found;
    show();
  };
  const opened = () => {
    state = { kind: "open" };
    position = null;
    announce(`You borrowed ${dUSD}.`);
    void reload();
  };
  const paid = () => {
    state = { kind: "repaid" };
    position = null;
    // Gone without a repayment from this page.
    if (!visit.repaid) visit.loan = undefined;
    announce(visit.repaid ? "Loan repaid." : "The pool has no debt of yours.");
    void reload();
  };

  async function act(work: () => Promise<void>, of: "loan" | "repay") {
    const before = visit.loan;
    started = performance.now();
    try {
      await work();
    } catch (error) {
      if (error instanceof Refused) {
        // The answer to "why" is in the prices of this moment.
        await reload();
        state = { kind: "refused", code: error.code };
        announce(error.message);
      } else {
        const problem = told(error);
        // What the pool has booked comes before any word about the loan.
        const open = of === "repay" || visit.pending?.step === "loan" ? await debtOpen(d!, visit) : undefined;
        if (of === "loan" && open) opened();
        else if (of === "repay" && open === false) {
          back = await returned(d!, visit);
          paid();
        } else {
          state = visit.pending ? { kind: "late", error: problem, of } : of === "repay" && open === undefined ? { kind: "unsure", error: problem, of }
            : of === "loan" && problem.problem === "network" && !problem.hash && !visit.trusted && visit.loan === before ? { kind: "down", asked: true }
            : { kind: "failed", error: problem, of };
          announce(state.kind === "down" ? texts.down : state.kind === "unsure" ? "The repayment has not been confirmed. Testnet cannot be read now." : problem.message);
        }
      }
    }
    calm.start();
    show();
  }
  function lend() {
    took = [];
    state = { kind: "waiting", step: 0 };
    show();
    void act(async () => {
      await borrow(d!, visit, at => {
        const step = stepOf[at], from = (state as { step: number }).step;
        if (step > from) [took[from], started] = [Math.round((performance.now() - started) / 1000), performance.now()];
        state = { kind: "waiting", step };
        show();
      });
      opened();
    }, "loan");
  }
  function giveBack() {
    state = { kind: "repaying" };
    show();
    void act(async () => {
      back = await repay(d!, visit);
      paid();
    }, "repay");
  }
  function check(of: "loan" | "repay") {
    const { error } = state as { error: TestnetError };
    state = { kind: "checking", of };
    show();
    void act(async () => {
      // Nothing waits for an answer, so only the pool can tell. act() asks it after every error.
      if (!visit.pending) throw error;
      const step = await checkLoan(visit);
      if (step === "loan") return opened();
      if (step === "repay") {
        back = await returned(d!, visit);
        return paid();
      }
      // An earlier step came through. The loan itself was never sent, and checking does not send it.
      const note = "The step before the loan went through. The loan is still to come.";
      state = { kind: "none", note };
      announce(note);
    }, of);
  }

  root.addEventListener("click", e => {
    const { act } = (e.target as Element).closest<HTMLElement>("[data-act]")?.dataset ?? {};
    if (!act || calm.pressed()) return;
    if (act === "lend") lend();
    if (act === "repay") giveBack();
    if (act === "reload") void reload();
    if (act === "check" && (state.kind === "late" || state.kind === "unsure")) check(state.of);
  });
  root.addEventListener("keydown", e => { if (e.repeat && e.key === "Enter") e.preventDefault(); });
  show();
  return (now: Board | null, failed: boolean) => {
    board = now;
    if (failed && !board && state.kind === "none") state = { kind: "down", asked: false };
    else if (!failed && state.kind === "down" && !state.asked) state = { kind: "none" };
    show();
    void look();
  };
}
