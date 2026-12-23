import type { Board, Desk } from "../data/desk";
import { span } from "../data/format";
import { badge, contractUrl, esc, put } from "./html";
import { say } from "./reasons";
import { afterFall, four } from "./words";

// The guard behind the loan, above the older ones. `failed` is whether testnet did not answer.
export function renderDeskGuard(root: HTMLElement, d: Desk | null, board: Board | null, failed: boolean) {
  root.hidden = !d;
  if (!d) return;
  const { state, reasons } = board?.guard ?? { state: "Normal", reasons: [] };
  const why = reasons.filter(r => r !== "FALLBACK_PRICE"), link = `<a href="${contractUrl(d.guards.both)}" target="_blank" rel="noopener">Its contract</a>`;
  put(root, `<div class="top"><h3>dUSTRY, the token of the loan above</h3>${board ? badge(state, !!board.stale) : ""}</div>
    <p>${!board ? failed ? "Testnet is not answering." : "Reading testnet." : board.stale ? `Our copy of the ${board.stale === "market" ? "market price" : "published value"} is ${span(board.now - board[board.stale].timestamp)} old, so there is no price for loans.`
      : `${board.price === null ? "No price for loans now." : `Price for loans <b class="num">${four(board.price)}</b>, market price copied ${span(board.now - board.market.timestamp)} ago.`} ${why.length ? esc(say(why).join(" ")) : board.price === null ? afterFall.settling(board) : "All checks pass."}`}
      Only the desk's contract can write its feeds. ${link}</p>`);
}
