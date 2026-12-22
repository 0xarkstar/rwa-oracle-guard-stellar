// The texts about a blend-nav run in README.md and docs/evidence.md, written from its record.
import { linkRun, recordPath, type Run, type Transaction } from "../attack/record.js";

type Loan = { status: string; transaction: string; requestedCETES: string };
type Pool = {
  key: string; oracle: string; state: string | null; reasons: string[]; priceServed: string | null; loan: Loan | null;
  CETES: { before: string; after: string | null }; lenderLoss: { CETES: string; usd: string } | null;
};
export type NavRecord = {
  scenario: string; network: string; status: string; startedAt: string; cleanupErrors: string[];
  transactions: Transaction[]; pools: Record<string, string>; settings: { attackCollateral: string };
  guards: Record<"during" | "restored", { withNav: { timestamp: string } }>;
  observations: {
    reporter: { snapshot: { volume_24h_usd: string; trades_24h: number } };
    makerAsks: { amount: string; price_r: { n: number; d: number } }[]; books: Record<"swept" | "waited", { asks: unknown[] }>;
  };
  result?: { prices: { CETES: string } };
  summary?: {
    nav: string; attackPrice: string; pools: Pool[]; thinMarketRaised: boolean;
    thinMarketLimits: { volume24hUsd: string; trades24h: number }; deviations: string[];
    marketHours: { opensUtc: string; closesUtc: string; loansRequestedAt: string; open: boolean };
    attacker: { capitalTUSDC: string; netUsd: string } | null;
    honestLoan: { pool: string; CETES: string; transaction: string } | null;
  };
};

// What the record does not hold: fees and close times from the chain, and the price of XLM when the loans were requested.
export type ChainFacts = {
  record: string; xlmUsd: string; xlmPriceAt: number;
  transactions: Record<string, { fee: string; rent: string; closedAt: string }>;
};

const keys = ["oneFeed", "severalFeeds", "withNav"];
const txUrl = (hash: string) => "https://stellar.expert/explorer/testnet/tx/" + hash;
const contract = (id: string) => `[\`${id}\`](https://stellar.expert/explorer/testnet/contract/${id})`;
const usd = (amount: string) => "$" + Number(amount).toFixed(2);
const tokens = (amount: string) => String(Number(Number(amount).toFixed(2)));

// The texts tell one story. A record that tells another needs other words, so it is refused.
export function checked(record: NavRecord) {
  const { summary: s, scenario, network, status, cleanupErrors } = record;
  const wrong: string[] = [];
  if (scenario !== "blend-nav" || network !== "testnet") throw new Error("Not a blend-nav record from testnet");
  if (status !== "complete" || cleanupErrors.length || !s) throw new Error("The run is not complete");
  wrong.push(...s.deviations);
  if (!s.marketHours.open) wrong.push("The loans were requested outside the market hours");
  if (s.thinMarketRaised) wrong.push("THIN_MARKET was raised, but the limits in README.md say it was not");
  if (s.pools.map(p => p.key).join() !== keys.join()) throw new Error("Unexpected pools");
  for (const { key, loan, priceServed, CETES, lenderLoss } of s.pools) {
    const refused = key === "withNav";
    if (loan?.status !== (refused ? "Refused" : "Borrowed")) wrong.push(`${key}: the loan was ${loan?.status ?? "not requested"}`);
    if (priceServed !== (refused ? null : s.attackPrice)) wrong.push(`${key}: the price was ${priceServed ?? "missing"}`);
    if (CETES.after === null || !lenderLoss) wrong.push(`${key}: the balances after the attack are missing`);
    else if (refused && (CETES.after !== CETES.before || Number(lenderLoss.usd))) wrong.push(`${key}: the lender lost something`);
  }
  if (record.observations.books.swept.asks.length || record.observations.books.waited.asks.length) {
    wrong.push("Asks were open between the purchase and the attacker's offer");
  }
  // Each outcome in the summary must be the transaction that the run sent for it.
  for (const [name, hash, label] of [
    ...s.pools.map(p => [p.key, p.loan?.transaction, "attacker requests loan " + p.key]),
    ["honest loan", s.honestLoan?.transaction, "honest borrow withNav"],
  ]) {
    const sent = record.transactions.filter(t => t.step === label).at(-1)?.hash;
    if (hash && hash !== sent) wrong.push(`${name}: the summary names another transaction than the run`);
  }
  if (!s.attacker) wrong.push("The attacker's balances are missing");
  if (s.honestLoan?.pool !== "withNav") wrong.push("The loan after the recovery is missing");
  if (wrong.length) throw new Error("The record does not support the text: " + wrong.join("; "));
  const [one, several, withNav] = s.pools as (Pool & { loan: Loan; lenderLoss: { CETES: string; usd: string } })[];
  return { ...s, one, several, withNav, attacker: s.attacker!, honestLoan: s.honestLoan! };
}

// Every transaction the README links, with the outcome it is linked for.
export function linked(record: NavRecord) {
  const { one, several, withNav, honestLoan } = checked(record);
  return [
    { hash: one.loan.transaction, successful: true }, { hash: several.loan.transaction, successful: true },
    { hash: withNav.loan.transaction, successful: false }, { hash: honestLoan.transaction, successful: true },
  ];
}

const last = (record: NavRecord, label: string) => {
  const found = record.transactions.filter(t => t.step === label).at(-1);
  if (!found) throw new Error("Missing transaction: " + label);
  return found.hash;
};

// The attacker's transactions up to the refused loan. Taking back the collateral afterwards is not part of the attack.
export const attackHashes = (record: NavRecord) => record.transactions
  .filter(t => /^(attacker (buys|supplies|offers|requests)|second attacker account) /.test(t.step)).map(t => t.hash);
export const makerReturn = (record: NavRecord) => last(record, "cleanup maker posts its asks again");

const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

// How the market was emptied, and for how long it stayed empty.
function market(record: NavRecord, facts: ChainFacts) {
  const time = (hash: string) => {
    const closed = facts.transactions[hash]?.closedAt;
    if (!closed) throw new Error("No close time for " + hash);
    return Date.parse(closed);
  };
  const asks = record.observations.makerAsks;
  return {
    amount: tokens(String(asks.reduce((sum, a) => sum + Number(a.amount), 0))),
    cost: asks.reduce((sum, a) => sum + Number(a.amount) * a.price_r.n / a.price_r.d, 0).toFixed(2),
    minutes: Math.round((time(makerReturn(record)) - time(last(record, "attacker buys out the asks"))) / 60_000),
  };
}

// The attack against its fees, in the XLM price at the time.
function fees(record: NavRecord, facts: ChainFacts) {
  const paid = attackHashes(record).map(hash => {
    const fact = facts.transactions[hash];
    if (!fact) throw new Error("No fee for " + hash);
    return fact;
  });
  const sum = (key: "fee" | "rent") => paid.reduce((total, f) => total + Number(f[key]), 0) / 1e7;
  const total = sum("fee"), cost = total * Number(facts.xlmUsd);
  if (cost <= Number(record.summary!.attacker!.netUsd)) throw new Error("The attack paid after fees, so the text needs other words");
  return { count: words[paid.length] ?? String(paid.length), total: total.toFixed(2), rent: sum("rent").toFixed(2), usd: "$" + Math.round(cost),
    deposit: (Number(facts.transactions[last(record, "attacker supplies tUSTRY oneFeed")].fee) / 1e7).toFixed(2) };
}

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export function readmeBlock(record: NavRecord, facts: ChainFacts) {
  const s = checked(record);
  const sold = market(record, facts);
  const collateral = Number(record.settings.attackCollateral) / 1e7;
  const { one, several, withNav, honestLoan } = s;
  const loanUsd = Number(one.loan.requestedCETES) * Number(record.result!.prices.CETES);
  const losses = [one, several].map(p => usd(p.lenderLoss.usd));
  const lost = losses[0] === losses[1] ? `${losses[0]} short in each of the first two pools` : `${losses.join(" and ")} short in the first two pools`;
  const lent = (p: typeof one) => `[lent ${tokens(p.loan.requestedCETES)} CETES](${txUrl(p.loan.transaction)})`;
  return `On ${day(record.startedAt)} we staged this attack on testnet. The token is tUSTRY, our demo treasury token. Its issuer's value was ${usd(s.nav)}.

The attacker first bought all ${sold.amount} tUSTRY that our market maker offered, for ${sold.cost} demo dollars. Then it traded a little tUSTRY between two accounts of its own at ${usd(s.attackPrice)}, and both price feeds reported ${usd(s.attackPrice)}. For about ${words[sold.minutes] ?? sold.minutes} minutes nobody else offered any, including our market maker. An active one makes this attack harder.

Three lending pools with the same code and settings got the same request: lend ${tokens(one.loan.requestedCETES)} CETES, a test version of a Mexican treasury token, against ${tokens(String(collateral))} tUSTRY. At honest prices that is a loan of about ${usd(String(loanUsd))} against ${usd(String(collateral * Number(s.nav)))}.

| What the pool reads | Price it got | Answer |
| --- | --- | --- |
| One price feed | ${usd(one.priceServed!)} | ${lent(one)} |
| Two price feeds, compared by our guard without the issuer's value | ${usd(several.priceServed!)} | ${lent(several)} |
| Two price feeds and the issuer's value, compared by our guard | none | [**refused**](${txUrl(withNav.loan.transaction)}) |

The lender was left ${lost} and lost nothing in the third. After the price had recovered, the third pool [lent ${tokens(honestLoan.CETES)} CETES](${txUrl(honestLoan.transaction)}) to another account.

We played every part. Both feeds are mocks, and our script wrote the price of the attacker's trade into them. The second pool uses a copy of our guard without the issuer's value. The pools are our own instance of Blend's published code, the [same code](docs/evidence.md#state-of-the-seven-pools) that three pools on mainnet run. See the [details](docs/evidence.md#three-pools), the [record](${recordPath(record as Pick<Run, "scenario" | "startedAt">)}) and the [limits](#limits).`;
}

export function evidenceBlock(record: NavRecord, facts: ChainFacts) {
  const s = checked(record);
  const sold = market(record, facts), cost = fees(record, facts);
  const closed = [s.one, s.several, s.withNav].map(p => facts.transactions[p.loan.transaction].closedAt.slice(11, 19));
  const step = (text: string, label: string) => `[${text}](${txUrl(last(record, label))})`;
  const rows = [
    ["One feed", s.one, "`sdexFeed`"], ["Several feeds", s.several, "Guard without NAV"], ["Several feeds and NAV", s.withNav, "Guard"],
  ] as const;
  const { marketHours: hours, attacker, thinMarketLimits: limits } = s;
  const { volume_24h_usd: volume, trades_24h: trades } = record.observations.reporter.snapshot;
  const halt = "reporter post_snapshot withNav";
  // The guard keeps one entry per round. A recovery in the same round replaces the halt there.
  const replaced = record.guards.during.withNav.timestamp === record.guards.restored.withNav.timestamp;
  const state = (p: Pool) => p.state === null ? "no guard" : `\`${p.state.toUpperCase()}\`` + (p.reasons.length ? ` (${p.reasons.map(r => `\`${r}\``).join(", ")})` : "");
  return `[Record](../${recordPath(record as Pick<Run, "scenario" | "startedAt">)}), ${day(record.startedAt)}. The three loan requests closed at ${closed[0]}, ${closed[1]} and ${closed[2]} UTC.

| Pool | Pool contract | Oracle it reads |
| --- | --- | --- |
${rows.map(([name, p, oracle]) => `| ${name} | ${contract(record.pools[p.key])} | ${oracle} ${contract(p.oracle)} |`).join("\n")}

| Pool | State of its guard | Price served | Loan of ${tokens(s.one.loan.requestedCETES)} CETES | CETES in the pool, before and after | Debt above the honest value of the collateral |
| --- | --- | --- | --- | --- | --- |
${rows.map(([name, p]) => `| ${name} | ${state(p)} | ${p.priceServed === null ? "none" : usd(p.priceServed)} | [${p.loan.status === "Refused" ? "failed on chain" : "paid out"}](${txUrl(p.loan.transaction)}) | ${tokens(p.CETES.before)}, ${tokens(p.CETES.after!)} | ${tokens(p.lenderLoss.CETES)} CETES (${usd(p.lenderLoss.usd)}) |`).join("\n")}

The attacker's first account ${step(`bought all ${sold.amount} tUSTRY on offer`, "attacker buys out the asks")} from our market maker for ${sold.cost} tUSDC. When that trade had left the averaging window of five minutes, it ${step("offered a little at the false price", "attacker offers tUSTRY")} and its second account ${step("bought it", "second attacker account buys")}. Our script measured that price on the testnet DEX and wrote it to ${step("`sdexFeed`", "reporter sdexFeed")} and ${step("`secondaryFeed`", "reporter secondaryFeed")}. The guard with the NAV halted when ${step("the new market snapshot was stored", halt)}. This run contains no challenge.

Our market maker ${step("posted its offers again", "cleanup maker posts its asks again")} about ${words[sold.minutes] ?? sold.minutes} minutes after the purchase, when the loans had been requested. Until then the attacker's was the only offer to sell. A market maker that posts new offers in that time makes the attack harder.

The attacker used ${Number(attacker.capitalTUSDC).toFixed(2)} tUSDC and gained ${usd(attacker.netUsd)} before fees, with tUSTRY counted at its NAV. Its ${cost.count} transactions cost ${cost.total} testnet XLM, about ${cost.usd} at the price of $${Number(facts.xlmUsd).toFixed(4)} that Reflector had on testnet then. So this small attack did not pay after fees. The point is the lender's loss. Of the fees, ${cost.rent} XLM were storage rent, and each of the three deposits cost ${cost.deposit} XLM. Rent does not depend on the amount: in a simulation on testnet the fee was the same for a deposit of 0.1 and of 1 tUSTRY.

The token's market was open, ${hours.opensUtc} to ${hours.closesUtc} UTC on weekdays. After the recovery another account [borrowed ${tokens(s.honestLoan.CETES)} CETES](${txUrl(s.honestLoan.transaction)}) from the third pool.

**What the chain shows.** ${replaced
    ? `The recovery fell into the same 300-second round as the attack, so the guards' stored history shows only ${usd(s.nav)} for that round. The halt is shown by the event in ${step("this transaction", halt)}.`
    : `The halt is in the event of ${step("this transaction", halt)} and in the guard's stored history.`} The guard without the NAV did not change its state, so it emitted no such event. That it served ${usd(s.several.priceServed!)} rests on our record and on the loan itself: ${tokens(s.several.loan.requestedCETES)} CETES against ${tokens(String(Number(record.settings.attackCollateral) / 1e7))} tUSTRY, which this pool refused at the honest price in a simulation.

**\`FALLBACK_PRICE\`** means that the guard's own report repeats its last usable price. In \`HALT\` the guard does not serve it: \`lastprice\` returned nothing to the pool.

**\`THIN_MARKET\` was not raised.** The limits are ${usd(limits.volume24hUsd)} and ${limits.trades24h} trades in 24 hours, and the snapshot had ${usd(String(Number(volume) / 1e14))} in ${trades} trades. The attacker's own trades in this run, ${Number(attacker.capitalTUSDC).toFixed(2)} tUSDC, pass the volume limit alone. This check did not stop the attack. The NAV did.`;
}

export function fill(text: string, name: string, block: string) {
  const [start, end] = [`<!-- ${name}:start -->`, `<!-- ${name}:end -->`];
  const [from, to] = [text.indexOf(start), text.indexOf(end)];
  if (from < 0 || to < from) throw new Error(`Missing ${name} markers`);
  return `${text.slice(0, from + start.length)}\n${block}\n${text.slice(to)}`;
}

export function fillEvidence(text: string, record: NavRecord, facts: ChainFacts, setup: Transaction[]) {
  const line = (into: string, name: string, path: string, transactions: Transaction[]) =>
    linkRun(into, name as Run["scenario"], path, transactions);
  const run = line(fill(text, "blend-nav-result", evidenceBlock(record, facts)), record.scenario,
    recordPath(record as Pick<Run, "scenario" | "startedAt">), record.transactions);
  return line(run, "blend-nav-setup", "deployments/testnet.json", setup);
}

export type Count = { command: string; text: string };

export function contractCounts(command: string, output: string): Count {
  const passed: [string, number][] = [];
  for (const [, crate, count] of output.matchAll(/Running unittests .*?deps\/(\w+)-|test result: ok\. (\d+) passed/g)) {
    if (crate) passed.push([crate, 0]);
    else if (passed.length) passed[passed.length - 1][1] += Number(count);
  }
  const crates = passed.filter(([, count]) => count).sort((a, b) => b[1] - a[1]);
  if (!crates.length) throw new Error("No contract tests found");
  return { command, text: `${crates.reduce((sum, [, count]) => sum + count, 0)} (${crates.map(c => c.join(" ")).join(", ")})` };
}

export function fillCounts(text: string, counts: Count[]) {
  return counts.reduce((all, { command, text: count }) => {
    const row = all.split("\n").find(line => line.startsWith(`| \`${command}\` |`));
    if (!row) throw new Error("Missing row for " + command);
    return all.replace(row, () => `| \`${command}\` | ${count} |`);
  }, text);
}
