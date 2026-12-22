import { expect, it } from "vitest";
import type { Live } from "../src/data/live";
import { answered, emptyPage, headline, later } from "../src/ui/page";

const good = { board: { ok: true, value: { assets: [] } }, challenges: { ok: true, value: {} }, consumers: { ok: true, value: {} } } as unknown as Live;
const down = { ok: false, reason: "node is down" } as const;

it("keeps an old value after a failed read but not as a current one", () => {
  const first = answered(emptyPage(1000), good, 1000);
  expect(first.board).toMatchObject({ readAt: 1000, failed: false, current: true });
  const second = answered(first, { ...good, board: down }, 1060);
  expect(second.board).toEqual({ value: first.board.value, readAt: 1000, failed: true, current: false });
  expect(second.challenges).toMatchObject({ readAt: 1060, current: true });
  expect(answered(second, good, 1120).board).toMatchObject({ readAt: 1120, failed: false, current: true });
});

it("has no value to show when the first read fails", () => {
  expect(answered(emptyPage(1000), { ...good, board: down }, 1000).board).toEqual({ value: null, readAt: null, failed: true, current: false });
});

it("stops calling a value current once a read is overdue", () => {
  const page = answered(emptyPage(1000), good, 1000);
  expect(later(page, 1090, true).board.current).toBe(true);
  expect(later(page, 1091, true).board.current).toBe(false);
});

it("says in the header when testnet has no rounds", () => {
  expect(headline(emptyPage(1000))).toEqual(["", "Reading testnet"]);
  expect(headline(answered(emptyPage(1000), good, 1000))).toEqual(["old", "No rounds on testnet"]);
  const board = { ok: true, value: { assets: [{ roundTs: 900 }] } } as unknown as Live["board"];
  expect(headline(answered(emptyPage(1000), { ...good, board }, 1000))).toEqual(["live", "Last round 2 min ago"]);
  expect(headline(answered(emptyPage(1000), { ...good, board: down }, 1000))).toEqual(["err", "Testnet not answering"]);
});
