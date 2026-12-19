import {
  Account, Contract, Networks, TransactionBuilder, nativeToScVal as sc, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import type { Deployment } from "./config.js";

const flags = [
  "SOURCES_LOW", "NO_SOURCES", "DISPERSION", "NAV_STALE", "FX_STALE", "NAV_DEVIATION",
  "NAV_JUMP", "CLOSED_MARKET_MOVE", "SNAPSHOT_STALE", "THIN_MARKET", "ISSUER_FREEZE",
  "REDEMPTIONS_PAUSED", "CHALLENGED", "ADMIN_HALT", "FALLBACK_PRICE", "SOURCE_CHANGE", "REFRESH_REQUIRED",
];

export function reasons(mask: number) {
  return flags.filter((_, bit) => mask & (1 << bit));
}

type Round = { state: ["Normal" | "Caution" | "Halt"]; timestamp: bigint };
export type Report = Round & {
  price: bigint; nav_usd?: bigint | null; median?: bigint | null; reasons: number;
  sources_fresh: number; sources_total: number;
};

export class GuardSimulationError extends Error {}

export function guard(ids: Deployment) {
  const server = new rpc.Server("https://soroban-testnet.stellar.org");
  const contract = new Contract(ids.guard);
  const symbol = (value: string) => sc(value, { type: "symbol" });
  const stellar = (id: string) => sc([symbol("Stellar"), sc(id, { type: "address" })]);
  const assets = new Map([["tUSTRY", stellar(ids.tUSTRY)], ["XLM", sc([symbol("Other"), symbol("XLM")])]]);
  if (ids.CETES) assets.set("CETES", stellar(ids.CETES));

  async function read<T>(method: string, name: string, ...args: xdr.ScVal[]): Promise<T> {
    const tx = new TransactionBuilder(new Account(ids.distributor, "0"), {
      fee: "200000", networkPassphrase: Networks.TESTNET,
    }).addOperation(contract.call(method, assets.get(name)!, ...args)).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new GuardSimulationError("Guard simulation failed");
    return scValToNative(sim.result.retval);
  }

  return {
    supports: (name: string) => assets.has(name),
    status: (name: string) => read<Report>("status", name),
    evaluate: (name: string) => read<Report>("evaluate", name),
    async history(name: string, timestamp: bigint) {
      const rounds = await Promise.all([0n, 300n, 600n].filter(delta => delta <= timestamp).map(delta =>
        read<Round | null>("round_at", name, sc(timestamp - delta, { type: "u64" }))));
      return rounds.flatMap(round => round ? [{
        timestamp: Number(round.timestamp), state: round.state[0].toUpperCase(),
      }] : []);
    },
  };
}

export function signal(report: Report) {
  return {
    state: report.state[0].toUpperCase(), reasons: reasons(report.reasons),
    price: report.price.toString(), nav_usd: report.nav_usd?.toString() ?? null,
    median: report.median?.toString() ?? null, decimals: 14,
    sources_fresh: report.sources_fresh, sources_total: report.sources_total,
    timestamp: Number(report.timestamp),
  };
}
