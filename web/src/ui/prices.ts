import type { Board, Desk } from "../data/desk";
import { span } from "../data/format";
import type { MainnetUstry } from "../data/ustry";
import { sources } from "../../../shared/ustry";
import { contractUrl } from "./html";
import { afterFall, draw, four, gap, long, percent, tooOld } from "./words";

const mainnet = (id: string) => `https://stellar.expert/explorer/public/contract/${id}`;
const link = (url: string, text: string) => `<a href="${url}" target="_blank" rel="noopener">${text}</a>`;

// The real USTRY prices on mainnet beside the copies that the desk uses. `ustry` is null until the first answer.
export function mountPrices(root: HTMLElement, d: Desk | null, again: () => void) {
  root.innerHTML = `<details class="part"><summary><h2 id="h-prices">The real prices behind this demo</h2> <span>USTRY on Stellar's main network, and our copies on testnet.</span></summary><div class="now"></div>
    <p class="under">Testnet has no real USTRY market, so we copy both numbers from the main network. A price you make false never leaves testnet.</p></details>`;
  root.addEventListener("click", e => { if ((e.target as Element).closest("[data-act]")) again(); });
  const unread = d ? "This page has no answer from testnet either, so there is no copy" : "There is no copy on testnet";
  const now = root.querySelector<HTMLElement>(".now")!;
  return (ustry: MainnetUstry | null, board: Board | null) => {
    const market = ustry?.market.ok ? ustry.market.value : null, value = ustry?.publishedValue.ok ? ustry.publishedValue.value : null;
    // A contract that answers without a price is not the same as a network that does not answer.
    const empty = !!ustry && !ustry.publishedValue.ok && !!ustry.publishedValue.empty, noMarket = !!ustry && !ustry.market.ok && !!ustry.market.empty, off = !!ustry && !market && !value && !empty && !noMarket;
    // Without an answer from mainnet the last copies stand in, and the page says so.
    const shown = { market: market?.raw ?? (ustry && board?.market.price), value: value?.raw ?? (ustry && board?.value.price) };
    const age = (own: { ageSecs: number } | null, limit?: number, copy?: number, none = "Not answering.") => own ? `${span(own.ageSecs)} old${tooOld(own.ageSecs, limit) ? ", too old to count" : ""}.`
      : !ustry ? "Reading." : board && copy ? `${none} Last copy, ${span(board.now - copy)} old.` : none;
    const cell = (title: string, price: bigint | null | undefined, own: { ageSecs: number } | null, limit: number | undefined, text: string) =>
      `<div class="${ustry && !own ? "gone" : own && tooOld(own.ageSecs, limit) ? "late" : ""}"><h3>${title}</h3><p class="big num">${price ? four(price) : "…"}</p><p>${text}</p></div>`;
    const far = shown.market && shown.value ? gap(shown.market, shown.value) : null;
    const copyAge = board && board.now - board.market.timestamp, leftSecs = board && board.marketAgeSecs - copyAge!;
    const rule = board && afterFall.rule(board);
    // The bar ends 2 points beyond the limit for a fall, at 5% on both sides for a limit of 3%.
    const end = board && board.haltBps / 100 + 2, at = board && far !== null ? 50 + Math.max(-end!, Math.min(end!, far * 100)) / end! * 50 : 0;
    const zones = board && far !== null ? `<div class="zones" role="img" aria-label="The market is ${percent(far)} ${far < 0 ? "below" : "above"} the published value." style="grid-template-columns:2fr ${2 * end! - 2}fr"><span class="c">${afterFall.zones[0]}</span><span class="n">${afterFall.zones[1]}</span><i style="left:${at}%"></i></div>` : "";
    draw(now, `${off ? `<div class="after err"><p><b>The main network is not answering this page.</b> ${board ? `These are the last values we copied to testnet. ${
        board.stale || leftSecs! <= 0 ? "That copy is too old, so the comparing pool has stopped." : board.price === null ? "The comparing pool has no price now." : `The comparing pool can lend on that copy for ${span(leftSecs!)} more, then it stops until the next one.`}` : `${unread} to show instead.`}</p><button class="btn" type="button" data-act="again">Read again</button></div>` : empty ? `<div class="after err"><p><b>The published value is empty on the main network right now.</b> Its contract answers, but holds no price for USTRY. ${
        board ? `${board.price === null ? "This demo keeps" : "The comparing pool goes on with"} the last value we copied to testnet, ${span(board.now - board.value.timestamp)} old.` : `${unread} to show instead.`}</p></div>` : ""}
      <div class="src4">${cell("Market price", shown.market, market, board?.marketAgeSecs, `${age(market, board?.marketAgeSecs, board?.market.timestamp, noMarket ? "No price in it now." : undefined)} In USDC, from ${link(mainnet(sources.market.contract), "Reflector")}, a price service. On 23 December 2026 it followed the USTRY/USDC pool of Aquarius on Stellar.`)}
      ${cell("Published value", shown.value, value, board?.valueAgeSecs, `${age(value, board?.valueAgeSecs, board?.value.timestamp, empty ? "<b>Empty on the main network.</b>" : undefined)} ${link(mainnet(sources.publishedValue.contract), "Price contract")} on Stellar mainnet. It ${empty ? "matched" : "matches"} Etherfuse's public price; we could not confirm who runs it.`)}
      <div class="gap"><h3>Gap between them</h3><p class="big num">${far === null ? "…" : percent(far)}</p>${zones}<p>${rule ? `${rule} ${link(contractUrl(d!.guards.both), "Its guard contract")}`
        : far === null ? "" : `The market is ${far < 0 ? "below" : "above"} the published value.`}</p></div>
      <div class="${board?.stale ? "late" : ""}"><h3>Our copy on testnet</h3><p class="big num">${board ? span(board.now - board[board.stale ?? "market"].timestamp) : d ? "…" : "none"}</p><p>${!d ? "The contracts that hold it are not deployed yet."
        : !board ? "Not read yet." : `${board.stale === "value" ? `<b>The published value in it is too old.</b> It counts for ${long(board.valueAgeSecs)}. The comparing pool stops until the next copy.`
          : `${board.stale ? `<b>The market price in it is too old.</b> It counts for ${long(board.marketAgeSecs)}. The comparing pool stops until the next copy.`
            : `is the age of its market price, which counts for ${long(board.marketAgeSecs)}.`} Its published value is ${span(board.now - board.value.timestamp)} old and counts for ${long(board.valueAgeSecs)}.`} ${link(contractUrl(d.mirrors.market), "Our copy")}`}</p></div></div>`);
  };
}
