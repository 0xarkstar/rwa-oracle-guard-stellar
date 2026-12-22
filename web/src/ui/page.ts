import { isOld, span } from "../data/format";
import type { Board, Challenges, Consumers, Live, Section } from "../data/live";

// The last good answer of one part of the page. It is current only until the next read fails or is overdue.
export type Held<T> = { value: T | null; readAt: number | null; failed: boolean; current: boolean };
export type Page = {
  now: number; reading: boolean; board: Held<Board>; challenges: Held<Challenges>; consumers: Held<Consumers>;
};

export const refreshSecs = 60;
// One missed read, with room for a slow answer.
const overdueSecs = refreshSecs + 30;

const nothing = { value: null, readAt: null, failed: false, current: false };
export const emptyPage = (now: number): Page =>
  ({ now, reading: true, board: nothing, challenges: nothing, consumers: nothing });

// Keeps the old value when a read fails, but never as a current one.
function hold<T>(old: Held<T>, answer: Section<T>, readAt: number): Held<T> {
  return answer.ok ? { value: answer.value, readAt, failed: false, current: true } : { ...old, failed: true, current: false };
}

export function answered(page: Page, live: Live, readAt: number): Page {
  return {
    now: readAt, reading: false, board: hold(page.board, live.board, readAt),
    challenges: hold(page.challenges, live.challenges, readAt), consumers: hold(page.consumers, live.consumers, readAt),
  };
}

// The same answers seen at a later time, for example when a sleeping tab wakes up.
export function later(page: Page, now: number, reading: boolean): Page {
  const age = <T>(held: Held<T>): Held<T> =>
    ({ ...held, current: held.current && held.readAt !== null && now - held.readAt <= overdueSecs });
  return { now, reading, board: age(page.board), challenges: age(page.challenges), consumers: age(page.consumers) };
}

// The class and text of the one line about the guard in the page header.
export function headline({ now, board: { value, failed, current } }: Page): [kind: string, text: string] {
  if (failed) return ["err", "Testnet not answering"];
  if (!value || !current) return ["", "Reading testnet"];
  if (!value.assets.length) return ["old", "No rounds on testnet"];
  const last = Math.max(...value.assets.map(a => a.roundTs));
  return [isOld(last, now) ? "old" : "live", `Last round ${span(now - last)} ago`];
}
