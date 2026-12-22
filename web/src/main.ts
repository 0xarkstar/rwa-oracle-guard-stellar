import { loadLive, type ConsumerSide, type Live, type Missing, type Section } from "./data/live";
import { explain } from "./data/format";
import { activity, replays, unusable, type GuardView } from "./data/replay";

const utc = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";
const show = (id: string, lines: string[]) => { document.getElementById(id)!.textContent = lines.join("\n"); };

function section<T extends { missing: Missing[] }>(name: string, s: Section<T>, lines: (value: T) => string[]) {
  if (!s.ok) return [`${name}: could not be read (${s.reason})`, ""];
  return [name, ...lines(s.value), ...s.value.missing.map(m => `  ${m.what}: ${m.reason}`), ""];
}

function side(name: string, s: ConsumerSide | null) {
  if (!s) return [];
  const status = s.status ? JSON.stringify(s.status) : `vault ${s.vault} tUSDC`;
  return [`    ${name} #${s.id}: ${status}. ${s.rule}${s.question ? `. ${s.question}` : ""}`];
}

function live({ board, challenges, consumers }: Live) {
  return [
    ...section("Board", board, b => [`  read ${utc(b.readAt)}`, ...b.assets.flatMap(a => [
      `  ${a.code}: ${a.state}, ${a.lastRound.text}${a.lastRound.old ? " (keeper not running)" : ""}`,
      `    price ${a.price}, NAV ${a.nav ?? "none"}, median ${a.median ?? "none"}, sources ${a.fresh}/${a.total}, round ${utc(a.roundTs)}`,
      `    NAV band ${a.bandBps ? `caution ${a.bandBps.caution} bp, halt ${a.bandBps.halt} bp` : "none"}`,
      `    snapshot ${a.snapshot ? JSON.stringify(a.snapshot) : "none"}`,
      ...a.reasons.map(flag => `    ${flag}: ${explain(flag)}`),
      `    ${a.rounds.length} rounds`,
      ...a.rounds.map(r => `      ${utc(r.ts)} ${r.state} ${r.price ?? "no price"} ${r.reasons.join(", ")}`),
    ])]),
    ...section("Challenges", challenges, c => [`  pool ${c.pool} tUSDC`, ...c.challenges.map(x => `  ${JSON.stringify(x)}`)]),
    ...section("Consumers", consumers, c => c.consumers.flatMap(x =>
      [`  ${x.name}`, ...side("guard", x.guard), ...side("naive", x.naive)])),
  ];
}

const guard = (g: GuardView | null) => g ? ` [guard ${[g.state, ...g.reasons].join(" ")}]` : "";

show("replays", [...unusable.map(u => `${u.path} could not be used: ${u.reason}`), ...replays.flatMap(r => [
  `${r.scenario} (${r.path}, ${r.asset}, ${utc(r.startedAt)})`, `  ${r.outcome.summary}`,
  ...r.outcome.challenges.map(c => `  challenge ${JSON.stringify(c)}`),
  ...r.steps.map(s => `  ${utc(s.ts)} ${s.ledger ?? "no ledger"} ${s.phase} ${s.lane}: ${s.title}` +
    `${Object.entries(s.facts).map(([k, v]) => `; ${k}: ${v}`).join("")}${guard(s.guard)}`),
  "",
])]);
show("activity", activity.map(a =>
  `${a.run} (${utc(a.runStartedAt)}) ${utc(a.ts)} ${a.role} ${a.action} ${a.asset ?? ""} ${a.result}`));

show("live", live(await loadLive()));
