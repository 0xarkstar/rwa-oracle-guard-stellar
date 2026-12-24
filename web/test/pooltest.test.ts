import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loanTxs, replayFebruary } from "../src/pooltest/february";
import { testOurs } from "../src/pooltest/ours";
import { comparingPool } from "../src/pooltest/parts";
import { readPool, wrongAddress } from "../src/pooltest/pool";
import { isBad } from "../src/pooltest/scene";
import { compareRows, february, theirs } from "../src/ui/compare";
import { resultHtml } from "../src/ui/poolTest";
import { ContractError } from "../src/pooltest/host";
import { mainTest, moreTest, type Main } from "../src/pooltest/tests";
import { offline, recorded } from "./fixtures/offline";

// What the page shows before anybody runs a test. RECORD=1 writes it again from the recorded ledger entries.
const shown = new URL("../src/pooltest/saved/results.json", import.meta.url), run = new URL("./fixtures/ten-tokens-run.json", import.meta.url);
const read = (file: URL) => JSON.parse(readFileSync(file, "utf8"));
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

it("shows the results that the code gives on the recorded entries", { timeout: 60_000 }, async () => {
  const results = plain({ loans: loanTxs, february: await replayFebruary(offline()), ours: await testOurs(recorded("comparing-pool").world, comparingPool) });
  if (process.env.RECORD) writeFileSync(shown, JSON.stringify(results, null, 1) + "\n");
  expect(results).toEqual(read(shown));
  const { ours } = results;
  expect([ours.once, ours.twice, ours.steps, ours.reopened.outcome].map(isBad)).toEqual([false, false, false, false]);
  expect(ours.fallen).toEqual({ refused: "its price contract gives no price" });
  // What still gets through. The page has to say it first.
  expect([ours.bothFrozen, ours.lifted.outcome].map(isBad)).toEqual([true, true]);
  expect(ours.lifted.minutes).toBe(50);
});

it("tests a pool with ten collateral tokens, each by its own setting", { timeout: 120_000 }, async () => {
  const { world, pool: id } = recorded("ten-tokens"), pool = await readPool(id, world), tokens = pool.reserves.filter(r => r.lends > 0), messages: object[] = [];
  messages.push({ type: "pool", pool: { id, name: pool.name, status: pool.status, time: pool.at.time, seq: pool.at.seq, tokens: tokens.map(({ id, symbol, usd }) => ({ id, symbol, usd })) } });
  const mains: Record<string, Main> = {};
  for (const [i, token] of tokens.entries()) {
    const main = await mainTest(pool, token);
    if (!("value" in main)) throw new Error(main.why);
    mains[token.symbol] = main.value;
    messages.push({ type: "main", i, main });
  }
  for (const [i, token] of tokens.entries()) messages.push({ type: "more", i, more: await moreTest(pool, token, mains[token.symbol]) });
  if (process.env.RECORD) writeFileSync(run, JSON.stringify(messages) + "\n");
  expect(plain(messages)).toEqual(read(run));

  // No limit is set for XLM: once is enough. USDC has a fixed price. The others refuse once and lend on the second.
  const { XLM, USDC, ...limited } = mains;
  expect(XLM.limit).toEqual({ stored: 0, measured: null, breakers: 0 });
  expect(isBad(XLM.once!)).toBe(true);
  expect(USDC).toMatchObject({ kind: "fixed", once: null, twice: null });
  for (const { limit, once, twice, today, smallest } of Object.values(limited)) {
    expect(once).toEqual({ refused: "its price contract gives no price" });
    expect(isBad(twice!)).toBe(true);
    expect(limit!.measured! * 100).toBeGreaterThan(limit!.stored! * 0.97);
    expect(limit!.measured! * 100).toBeLessThanOrEqual(limit!.stored!);
    expect(smallest).toBeGreaterThan(1);
    expect(today).toBe("the pool is closed to new loans");
  }
});

it("measures the step that a circuit breaker accepts, also when the source has moved since the last stored price", { timeout: 60_000 }, async () => {
  const { world, pool: id } = recorded("circuit-breaker"), pool = await readPool(id, world), [token] = pool.reserves.filter(r => r.lends > 0);
  // 0.2% between the stored price and the source's. The breaker compares with neither of today's two, but with the last stored one.
  for (const raw of [token.raw!, token.raw! * 998n / 1000n, token.raw! * 1002n / 1000n]) {
    const main = await mainTest(pool, { ...token, raw });
    if (!("value" in main)) throw new Error(main.why);
    const { limit, once, twice, published, sources } = main.value;
    expect([sources, published, limit!.breakers]).toEqual([2, false, 1]);
    expect(limit!.measured).toBeGreaterThan(0.09);
    expect(limit!.measured).toBeLessThan(0.11);
    expect([once, twice].map(o => "refused" in o!)).toEqual([true, true]);
    const more = await moreTest(pool, { ...token, raw }, main.value);
    if (!("value" in more)) throw new Error(more.why);
    expect(isBad(more.value.steps!.outcome)).toBe(true);
    const row = resultHtml({ pool: { id, name: "", status: 0, time: 0, seq: 0, tokens: [token] }, mains: [main], mores: [more], state: "done" });
    expect(row).toMatch(/The largest step it accepted was (9\.\d|10(\.\d)?)%/);
    expect(row).not.toMatch(/one step is enough|No limit found/);
    // Without a step that it accepted, nothing may be said about small ones.
    const none = { value: { ...main.value, limit: { ...limit!, measured: 0 } } };
    expect(resultHtml({ pool: { id, name: "", status: 0, time: 0, seq: 0, tokens: [token] }, mains: [none], mores: [{ value: { ...more.value, steps: null } }], state: "done" })).toMatch(/Not tested: we found no step that it accepted/);
  }
});

it("does not guess how often a price is stored", async () => {
  const { world, pool: id } = recorded("ten-tokens"), pool = await readPool(id, world), token = pool.reserves.find(r => r.symbol === "EURC")!, run = world.run.bind(world);
  world.run = (at, f) => run(at, h => { const call = h.call.bind(h); h.call = (c, fn, args) => { if (fn === "resolution") throw new ContractError({ t: "err", v: 1, k: 0 }, "none"); return call(c, fn, args); }; return f(h); });
  expect(await mainTest(pool, token)).toEqual({ why: "We could not read how often this price is stored." });
});

it("reads a pool again when a transaction landed in between, and says so when that does not help", async () => {
  const { world, pool: id } = recorded("ten-tokens"), good = await world.now(), early = { ...good, time: good.time - 40 * 86_400 };
  let times = [early, good];
  world.now = async () => times.shift()!;
  expect((await readPool(id, world)).at).toEqual(good);
  times = [early, early];
  await expect(readPool(id, world)).rejects.toThrow("The pool changed while we read it. Run the test again.");
});

// The tokens of the pools named in docs/evidence.md, by address. RedStone's adapter hides from us that deJAAA's feed is a published value.
const nobody = "CDVQVKOY2YSXS2IC7KN6MNASSHPAO7UN2UR2ON4OI2SKMFJNVAMDX6DP";
it.each([
  ["USTRY", "CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR", false, null],
  ["CETES", "CAL6ER2TI6CTRAY6BFXWNWA7WTYXUXTQCHUBCIBU5O6KM3HJFG6Z6VXV", false, null],
  ["USTRY at its published value", "CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR", true, /published value alone/],
  ["deJAAA", "CC64WBDGS6QQP22QTTIACYIXT3WF7BBQEYOQPLTP7GTKYY7PZ74QYGSL", false, /have not checked/],
  ["Gami's token", "CCL3WITWFFXIHV2I52ECV5DPIEOFSTU3PBPR53ILPLF2IP5KHECXRUTY", false, /have not checked/],
  ["USPC", "CCIMELDVXPSNVYLMZB3YA7X52IIETA63PLHBVQJGQW3WSGEKHUC3EAPC", true, /published value alone/],
  ["XLM", "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA", false, /have not checked/],
  ["USDC", "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75", false, /have not checked/],
  // A name proves nothing.
  ["another USTRY", nobody, false, /have not checked/],
])("shows our results beside %s (%s) if it has both prices", (symbol, id, published, why) => {
  const saved = read(shown).ours, bad = { lent: 5, worth: 1, loans: [] };
  const main = { kind: "proxy", sources: 1, published, step: 86_400, today: null, limit: { stored: null, measured: null, breakers: 0 }, once: bad, twice: bad, smallest: 1.2 } as Main;
  for (const tested of [{ value: main }, undefined, { why: "it needs something else" }]) {
    // Before its own result a token on no list must not have ours either.
    const t = theirs({ pool: { id: "C", name: "P", status: 0, time: 0, seq: 0, tokens: [{ id, symbol, usd: 1 }] }, mains: [tested], mores: [], state: "stopped" }, 0);
    const own = compareRows(t, saved).flatMap(([, rows]) => rows.map(r => r.ours));
    if (!why || (published && !(tested && "value" in tested) && symbol.startsWith("USTRY at"))) {
      expect(t.unhelped).toBeNull();
      expect(own.every(Boolean)).toBe(true);
    } else {
      expect(t.unhelped).toMatch(tested && "value" in tested ? why : /have not checked/);
      expect(own.some(Boolean)).toBe(false);
    }
  }
});

it("tells February, what still gets through and what it costs, in this order", () => {
  const groups = compareRows(february, read(shown).ours);
  expect(groups.map(([name]) => name)).toEqual(["February's false price", "What still gets through", "What it costs"]);
  for (const [name, rows] of groups) expect(rows.some(r => r.ours!.tone === "bad")).toBe(name === "What still gets through");
  expect(groups[1][1].map(r => r.ours!.tone)).toEqual(["bad", "bad", "bad"]);
});

it("answers an address that is not a pool in plain words", async () => {
  expect(wrongAddress("")).toMatch(/^Paste/);
  expect(wrongAddress("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF")).toMatch(/account/);
  expect(wrongAddress("CBAKAZUE")).toMatch(/not a contract address/);
  const { world, pool } = recorded("ten-tokens");
  expect(wrongAddress(pool)).toBeNull();
  // The pool's oracle and a token without code: contracts, but no pools.
  const { oracle, reserves } = await readPool(pool, world);
  await expect(readPool(oracle, world)).rejects.toThrow(/not a Blend v2 or Precept pool/);
  // A contract with the calls of Blend's first version.
  const old = `CDVQVKOY2YSXS2IC7KN6MNASSHPAO7UN2UR2ON4OI2SKMFJNVAMDX6DP`, names = ["submit", "get_positions", "set_reserve"], text = (s: string) => [s.length, ...Buffer.from(s)];
  const exported = [names.length, ...names.flatMap(n => [...text(n), 0, 0])];
  world.codeOf.set(old, "old");
  world.addCode("old", new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, exported.length, ...exported, 10, 4, 1, 2, 0, 11])));
  await expect(readPool(old, world)).rejects.toThrow(/Blend's first version, which this test does not support/);
  await expect(readPool(reserves.find(r => world.codeOf.get(r.id) === null)!.id, world)).rejects.toThrow(/of a token/);
});
