import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { checked, contractCounts, evidenceBlock, fill, fillCounts, fillEvidence, linked, readmeBlock, type ChainFacts, type NavRecord } from "../src/blend/readme.js";

const root = new URL("../../", import.meta.url);
const hash = (digit: string) => digit.repeat(64);

// Invented values. No such run exists.
function record(): NavRecord {
  const pool = (key: string, transaction: string, lent: boolean) => ({
    key, oracle: "C-ORACLE-" + key, state: key === "oneFeed" ? null : lent ? "Normal" : "Halt", reasons: lent ? [] : ["NAV_DEVIATION"],
    priceServed: lent ? "8.00000000000000" : null, loan: { status: lent ? "Borrowed" : "Refused", transaction, requestedCETES: "60.0000000" },
    CETES: { before: "70.0000000", after: lent ? "10.0000000" : "70.0000000" },
    lenderLoss: { CETES: lent ? "43.2100000" : "0.0000000", usd: lent ? "2.59600000000000" : "0.00000000000000" },
  });
  return {
    scenario: "blend-nav", network: "testnet", status: "complete", startedAt: "2026-12-22T14:00:00.000Z", cleanupErrors: [],
    pools: { oneFeed: "C-POOL-1", severalFeeds: "C-POOL-2", withNav: "C-POOL-3" }, settings: { attackCollateral: "10000000" },
    guards: { during: { withNav: { timestamp: "300" } }, restored: { withNav: { timestamp: "300" } } },
    observations: {
      reporter: { snapshot: { volume_24h_usd: "1234000000000000", trades_24h: 6 } },
      makerAsks: [{ amount: "2.0000000", price_r: { n: 11, d: 10 } }, { amount: "3.0000000", price_r: { n: 6, d: 5 } }],
      books: { swept: { asks: [] }, waited: { asks: [] } },
    },
    result: { prices: { CETES: "0.05000000000000" } },
    transactions: ["attacker buys out the asks", "attacker offers tUSTRY", "second attacker account buys", "reporter sdexFeed",
      "reporter secondaryFeed", "reporter post_snapshot withNav", "attacker supplies tUSTRY oneFeed", "cleanup maker posts its asks again"]
      .map((step, i) => ({ step, hash: hash(String(i)) })).concat([
        { step: "attacker requests loan oneFeed", hash: hash("a") }, { step: "attacker requests loan severalFeeds", hash: hash("b") },
        { step: "attacker requests loan withNav", hash: hash("c") }, { step: "honest borrow withNav", hash: hash("d") },
      ]),
    summary: {
      nav: "1.00000000000000", attackPrice: "8.00000000000000", thinMarketRaised: false, deviations: [],
      thinMarketLimits: { volume24hUsd: "1.00000000000000", trades24h: 2 },
      pools: [pool("oneFeed", hash("a"), true), pool("severalFeeds", hash("b"), true), pool("withNav", hash("c"), false)],
      marketHours: { opensUtc: "13:30", closesUtc: "20:00", loansRequestedAt: "2026-12-22T14:09:30.000Z", open: true },
      attacker: { capitalTUSDC: "9.5000000", netUsd: "5.12600000000000" },
      honestLoan: { pool: "withNav", CETES: "4.0000000", transaction: hash("d") },
    },
  };
}

function facts(): ChainFacts {
  const at = (hash: string, fee: number, closedAt = "2026-12-22T14:09:35Z") => [hash, { fee: String(fee), rent: String(fee / 2), closedAt }];
  return {
    record: "runs/blend-nav-1797948000000.json", xlmUsd: "0.200000", xlmPriceAt: 0,
    transactions: Object.fromEntries([
      at(hash("0"), 1e7, "2026-12-22T14:02:00Z"), at(hash("1"), 1e7), at(hash("2"), 1e7), at(hash("6"), 34e7),
      at(hash("7"), 1e7, "2026-12-22T14:10:10Z"), at(hash("a"), 1e7), at(hash("b"), 1e7), at(hash("c"), 1e7, "2026-12-22T14:09:45Z"),
    ]),
  };
}

it("takes every value of the README block from the record", () => {
  const block = readmeBlock(record(), facts());
  for (const text of ["On 22 December 2026", "at $8.00", "value was $1.00", "bought all 5 tUSTRY that our market maker offered, for 5.80", "For about eight minutes nobody else",
    "against 1 tUSTRY", "a loan of about $3.00 against $1.00", "$2.60 short in each",
    `| $8.00 | [lent 60 CETES](https://stellar.expert/explorer/testnet/tx/${hash("a")}) |`,
    `| $8.00 | [lent 60 CETES](https://stellar.expert/explorer/testnet/tx/${hash("b")}) |`,
    `| none | [**refused**](https://stellar.expert/explorer/testnet/tx/${hash("c")}) |`,
    `[lent 4 CETES](https://stellar.expert/explorer/testnet/tx/${hash("d")})`, "(runs/blend-nav-1797948000000.json)"]) expect(block).toContain(text);
  expect(block.match(/\/tx\//g)).toHaveLength(4);
  expect(linked(record()).map(t => t.successful)).toEqual([true, true, false, true]);
});

it("names two different losses", () => {
  const changed = record();
  changed.summary!.pools[1].lenderLoss!.usd = "2.70000000000000";
  expect(readmeBlock(changed, facts())).toContain("$2.60 and $2.70 short in the first two pools");
});

it.each<[string, (r: NavRecord) => void]>([
  ["not complete", r => { r.status = "incomplete"; }],
  ["not complete", r => { r.cleanupErrors = ["feed"]; }],
  ["guard without NAV was Halt", r => { r.summary!.deviations = ["The guard without NAV was Halt"]; }],
  ["severalFeeds: the loan was Refused", r => { r.summary!.pools[1].loan!.status = "Refused"; }],
  ["withNav: the loan was Borrowed", r => { r.summary!.pools[2].loan!.status = "Borrowed"; }],
  ["withNav: the price was 1.005", r => { r.summary!.pools[2].priceServed = "1.005"; }],
  ["market hours", r => { r.summary!.marketHours.open = false; }],
  ["THIN_MARKET", r => { r.summary!.thinMarketRaised = true; }],
  ["loan after the recovery", r => { r.summary!.honestLoan = null; }],
  ["balances after the attack", r => { r.summary!.pools[0].CETES.after = null; }],
  ["Asks were open", r => { r.observations.books.waited.asks = [{}]; }],
  ["withNav: the summary names another", r => { r.summary!.pools[2].loan!.transaction = hash("e"); }],
  ["honest loan: the summary names another", r => { r.summary!.honestLoan!.transaction = hash("e"); }],
  ["Not a blend-nav record", r => { r.scenario = "blend-pool"; }],
])("refuses a record that tells another story: %s", (reason, change) => {
  const changed = record();
  change(changed);
  expect(() => checked(changed)).toThrow(reason);
});

it("says where the halt can be seen and why THIN_MARKET was not raised", () => {
  const same = evidenceBlock(record(), facts());
  expect(same).toContain(`history shows only $1.00 for that round. The halt is shown by the event in [this transaction](https://stellar.expert/explorer/testnet/tx/${hash("5")})`);
  expect(same).toContain("The limits are $1.00 and 2 trades in 24 hours, and the snapshot had $12.34 in 6 trades.");
  const later = record();
  later.guards.restored.withNav.timestamp = "600";
  expect(evidenceBlock(later, facts())).toContain("and in the guard's stored history");
});

it("sets the attacker's gain against the fees", () => {
  const block = evidenceBlock(record(), facts());
  expect(block).toContain("gained $5.13 before fees");
  expect(block).toContain("Its seven transactions cost 40.00 testnet XLM, about $8 at the price of $0.2000");
  expect(block).toContain("20.00 XLM were storage rent, and each of the three deposits cost 34.00 XLM");
  expect(block).toContain("closed at 14:09:35, 14:09:35 and 14:09:45 UTC");
  expect(() => evidenceBlock(record(), { ...facts(), xlmUsd: "0.1" })).toThrow("paid after fees");
});

it("fills the evidence and keeps the text around it", () => {
  const text = "before\n<!-- blend-nav-result:start -->\nold\n<!-- blend-nav-result:end -->\nafter\n- <!-- blend-nav -->\n- <!-- blend-nav-setup -->\nlast";
  const filled = fillEvidence(text, record(), facts(), [{ step: "deploy pool", hash: hash("e") }]);
  expect(filled).toMatch(/^before\n/);
  expect(filled).toMatch(/\nlast$/);
  expect(filled).not.toContain("old");
  expect(filled).toContain("| Several feeds and NAV | `HALT` (`NAV_DEVIATION`) | none | [failed on chain]");
  expect(filled).toContain("| 70, 10 | 43.21 CETES ($2.60) |");
  expect(filled).toContain(`[attacker offers tUSTRY 11111111](`);
  expect(filled).toContain(`<!-- blend-nav-setup --> [record](../deployments/testnet.json) · [deploy pool eeeeeeee](`);
  expect(fillEvidence(filled, record(), facts(), [{ step: "deploy pool", hash: hash("e") }])).toBe(filled);
  expect(() => fill("no markers", "blend-nav-result", "")).toThrow("markers");
});

it("keeps the committed texts equal to the latest record", () => {
  const readme = readFileSync(new URL("README.md", root), "utf8"), evidence = readFileSync(new URL("docs/evidence.md", root), "utf8");
  const records = readdirSync(new URL("runs/", root)).filter(name => /^blend-nav-\d+\.json$/.test(name)).sort()
    .map(name => JSON.parse(readFileSync(new URL("runs/" + name, root), "utf8")) as NavRecord).filter(r => r.status === "complete");
  const latest = records.at(-1);
  if (!latest) {
    // Before the run the place is marked and holds no result.
    expect(readme).toMatch(/<!-- blend-result:start -->\n[^|]*npm --prefix scripts run readme[^|]*<!-- blend-result:end -->/);
    return;
  }
  const facts: ChainFacts = JSON.parse(readFileSync(new URL("scripts/src/blend/chain-facts.json", root), "utf8"));
  const { blendNav } = JSON.parse(readFileSync(new URL("deployments/testnet.json", root), "utf8"));
  expect(fill(readme, "blend-result", readmeBlock(latest, facts))).toBe(readme);
  expect(fillEvidence(evidence, latest, facts, blendNav.setup)).toBe(evidence);
});

it("reads the counts of the contract tests and rewrites only the rows of the table", () => {
  const output = `     Running unittests src/lib.rs (target/debug/deps/market-0a1b)
test result: ok. 3 passed; 0 failed; 0 ignored
     Running unittests src/lib.rs (target/debug/deps/mocks-0a1b)
test result: ok. 0 passed; 0 failed; 0 ignored
     Running unittests src/lib.rs (/tmp/x/debug/deps/guard-0a1b)
test result: ok. 12 passed; 0 failed; 0 ignored
   Doc-tests guard
test result: ok. 0 passed; 0 failed; 0 ignored`;
  const count = contractCounts("cargo test", output);
  expect(count.text).toBe("15 (guard 12, market 3)");
  expect(fillCounts("top\n| `cargo test` | 1 |\nend", [count])).toBe("top\n| `cargo test` | 15 (guard 12, market 3) |\nend");
  expect(() => fillCounts("no table", [count])).toThrow("Missing row");
});
