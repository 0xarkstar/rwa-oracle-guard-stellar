import { Account, Address, Contract, Networks, rpc, scValToNative, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { mainnetRpcUrls, problem, readSource, sources, type Call, type Source, type SourceKey } from "../../../shared/ustry";
import { usd } from "./format";
import type { Section } from "./live";
import { ledgerTime } from "./playground";

export type MainnetPrice = Omit<Source, "maxAgeSecs"> & {
  // The contract on a public explorer.
  url: string;
  // Exact decimal text, and the same number with 14 decimals.
  price: string; raw: bigint;
  // The source's own time in Unix seconds, and its age at the latest mainnet ledger,
  // or at the visitor's clock when that ledger is more than two minutes behind it.
  timestamp: number; ageSecs: number;
  stale: boolean;
};
export type MainnetUstry = Record<SourceKey, Section<MainnetPrice>>;

type Server = Pick<rpc.Server, "simulateTransaction" | "getTransaction">;
const nobody = StrKey.encodeEd25519PublicKey(new Uint8Array(32));

// Read-only. Nothing on mainnet is signed or sent.
const simulator = (server: Server): Call => async (contract, method, token) => {
  const args = token ? [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), Address.fromString(token).toScVal()])] : [];
  const tx = new TransactionBuilder(new Account(nobody, "0"), { fee: "100", networkPassphrase: Networks.PUBLIC })
    .addOperation(new Contract(contract).call(method, ...args)).setTimeout(0).build();
  const answer = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(answer) || !answer.result) throw new Error("The contract call failed");
  return scValToNative(answer.result.retval);
};

// A server whose ledger is this far behind the clock may have stopped. Ledgers close every few seconds.
const maxLagSecs = 120;

async function read(server: Server, source: Source): Promise<{ value: MainnetPrice; ledger: number; behind: boolean }> {
  const { price, timestamp } = await readSource(source, simulator(server));
  // Read after the price, so that the ledger is not behind it.
  const ledger = await ledgerTime(server), clock = Math.floor(Date.now() / 1000);
  const behind = clock - ledger > maxLagSecs;
  const now = BigInt(behind ? clock : ledger);
  const found = problem(source, { price, timestamp }, now);
  if (found && found !== "stale") throw new Error("The contract returned an unusable price");
  const { maxAgeSecs, ...shown } = source;
  return { ledger, behind, value: {
    ...shown, url: "https://stellar.expert/explorer/public/contract/" + source.contract,
    price: usd(price), raw: price, timestamp: Number(timestamp), ageSecs: Number(now - timestamp), stale: found === "stale",
  } };
}

const publicServers = () => mainnetRpcUrls.map(url => new rpc.Server(url, { timeout: 15_000 }));

// How long the other servers get once one has given a price that is not old.
const graceMs = 1_000;

// Asks all servers at once and shows the newest price, because one whose ledger has stopped can be the fastest.
// Never rejects. A source that no server could read says so and leaves the others alone.
export async function loadUstry(servers: Server[] = publicServers()): Promise<MainnetUstry> {
  const load = async (source: Source): Promise<Section<MainnetPrice>> => {
    let best: Awaited<ReturnType<typeof read>> | undefined;
    const reads = servers.map(async server => {
      const answer = await read(server, source);
      // With the same price, the newer ledger gives the truer age.
      if (!best || (answer.value.timestamp - best.value.timestamp || answer.ledger - best.ledger) > 0) best = answer;
      if (answer.behind || answer.value.stale) throw new Error("Another server may have a newer price");
    });
    const all = Promise.allSettled(reads);
    await Promise.race([all, Promise.any(reads).then(() => new Promise(done => setTimeout(done, graceMs)), () => all)]);
    if (best) return { ok: true, value: best.value };
    return { ok: false, reason: `${source.name} is not available: no public mainnet server returned a usable price` };
  };
  const [market, redStone, publishedValue] = await Promise.all(
    [sources.market, sources.redStone, sources.publishedValue].map(load));
  return { market, redStone, publishedValue };
}
