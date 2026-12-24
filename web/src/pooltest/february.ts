import type { World } from "./chain";
import { fromBase64 } from "./chain";
import { ContractError, type Native } from "./host";
import { NotTested } from "./pool";
import { priced, reasonOf } from "./scene";
import saved from "./saved/february.json";
import { plain, show, V, type Val } from "./values";

// 22 February 2026 on YieldBlox: both loans, run on the ledger entries of that night with the contracts' own code.
const pool = "CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS", oracle = "CD74A3C54EKUVEGUC6WNTUPOTHB624WFKXN3IYTFJGX3EHXDXHCYMXXR";
const reflector = "CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M", ustry = "CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR";
const names: Record<string, string> = { CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75: "USDC", CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA: "XLM" };
export const loanTxs = saved.loans.map(l => l.tx);

type Round = { USTRY: string; XLM: string };
const rounds = saved.rounds as Record<string, Round>, firstRound = 1771719300, step = 300;
// What Reflector stored for USTRY at 00:10, from scripts/data/ustry/market.csv.gz.
const honest = 105_742_379_403_813n;
// `false`: the false price as it was stored. `once`: asked one second before the second round. `honest`: no false price at all.
export type Night = "false" | "once" | "honest";
export type LoanRun = { lent: number; symbol: string; debt: string } | { refused: string };

async function loan(world: World, i: number, night: Night): Promise<LoanRun> {
  const { args, entries, ledger, time: asked } = saved.loans[i], time = night === "once" ? firstRound + step - 1 : asked;
  for (const e of entries) world.put({ c: e.c, k: fromBase64(e.key), t: "temporary" in e ? 0 : 1 }, e.val === null ? null : fromBase64(e.val));
  const newest = Math.floor(time / step) * step, sent: [string, bigint][] = [];
  const at = (asset: Val, t: number) => {
    const isUstry = show(asset) === `[Stellar,${ustry}]`, round = rounds[t] ?? rounds[firstRound];
    return priced(!isUstry ? BigInt(round.XLM) : night === "honest" || t < firstRound ? honest : BigInt(round.USTRY), t);
  };
  const feed: Native = {
    last_timestamp: () => V.u64(newest), lastprice: (_, a) => at(a[0], newest), price: (_, a) => at(a[0], Number(plain(a[1]))),
    prices: (_, a) => V.vec(Array.from({ length: Number(plain(a[1])) }, (_, k) => at(a[0], newest - k * step))),
  };
  const token = (id: string): Native => {
    const balance = world.state.get(`${id}|persistent|[Balance,${pool}]`), cash = balance ? plain(balance).amount as bigint : 0n;
    return { transfer: (_, a) => {
      const amount = plain(a[2]) as bigint;
      if (amount > cash) throw new ContractError({ t: "err", v: 10, k: 0 }, "the pool has too little of the token");
      sent.push([names[id], amount]);
      return V.void;
    } };
  };
  const config = world.state.get(`${pool}|instance|Config`);
  if (config?.t !== "map") throw new NotTested("The record of February is incomplete.");
  const native = { [reflector]: feed, ...Object.fromEntries(Object.keys(names).map(id => [id, token(id)])) };
  const run = await world.run({ seq: ledger, time, native }, h => {
    // The entry is from after the incident, when the pool had been closed. That night it was open.
    h.written.set(`${pool}|instance|Config`, { t: "map", v: config.v.map(([k, v]) => k.t === "sym" && k.v === "status" ? [k, V.u32(1)] : [k, v]) });
    return h.call(pool, "submit", args.map(fromBase64));
  });
  if (!run.ok) return { refused: reasonOf(run.e) };
  if (sent.length !== 1) throw new NotTested("The loan did not pay out one token.");
  const debts = Object.values(plain(run.v).liabilities) as bigint[];
  return { lent: Number(sent[0][1]) / 1e7, symbol: sent[0][0], debt: String(debts[0]) };
}

export type February = Record<Night, LoanRun[]>;
// The contracts' code comes from the ledger, by its hash. Everything else is in the record.
export async function replayFebruary(world: World): Promise<February> {
  for (const [c, { code, instance }] of Object.entries(saved.contracts)) {
    for (const [key, val] of instance) world.put({ c, k: fromBase64(key), t: 2 }, fromBase64(val));
    world.codeOf.set(c, code);
  }
  await world.fetchCode(Object.values(saved.contracts).map(c => c.code));
  const out = {} as February;
  for (const night of ["honest", "once", "false"] as const) out[night] = [await loan(world, 0, night), await loan(world, 1, night)];
  return out;
}
