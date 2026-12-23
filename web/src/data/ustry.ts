import { Account, Address, Contract, Networks, rpc, scValToNative, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { mainnetRpcUrls, newest, NoPrice, problem, readSource, sources, type Call, type Reading, type Source, type SourceKey } from "../../../shared/ustry";
import { usd } from "./format";
import type { Section } from "./live";
import { ledgerTime } from "./visitor";

export type MainnetPrice = Omit<Source, "maxAgeSecs"> & {
  // The contract on a public explorer.
  url: string;
  // Exact decimal text, and the same number with 14 decimals.
  price: string; raw: bigint;
  // The source's own time in Unix seconds, and its age at the latest mainnet ledger,
  // or at the visitor's clock when no public server's ledger moves any more.
  timestamp: number; ageSecs: number;
  stale: boolean;
};
// `empty` tells a contract that answers without a price from one that nobody could read.
export type MainnetUstry = Record<SourceKey, Section<MainnetPrice> & { empty?: boolean }>;

type Server = Pick<rpc.Server, "simulateTransaction" | "getTransaction" | "httpClient">;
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

// A server whose ledger is this far behind may have stopped. Ledgers close every few seconds.
const maxLagSecs = 120, moveSecs = 15;
// How long the other servers get once one has given an answer that counts.
const graceMs = 1_000;
const clock = () => Math.floor(Date.now() / 1000);
const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

// The time on mainnet is the newest ledger that any server knows. The visitor's clock can be wrong, so it only counts
// when no ledger moves any more. A server that stopped alone is known by the other one's ledger.
function network(servers: Server[]) {
  let latest = 0, stopped = false, over = false;
  const isCurrent = (ledger: number) => latest - ledger <= maxLagSecs;
  const time = async (server: Server) => {
    const ledger = await ledgerTime(server);
    if (!ledger) throw new Error("The server told no time");
    latest = Math.max(latest, ledger);
    return ledger;
  };
  // Resolves when this server's ledger is of now. When it is behind the clock, either the clock is ahead or the ledger
  // has stopped. A ledger that moves tells which.
  const moves = async (server: Server) => {
    const first = await time(server), end = performance.now() + moveSecs * 1000;
    if (clock() - first <= maxLagSecs) return;
    while (!over && performance.now() < end) {
      await pause(2000);
      const next = over ? first : await time(server).catch(() => first);
      if (next > first && isCurrent(next)) return;
    }
    throw new Error("This ledger does not move");
  };
  const known = Promise.any(servers.map(moves)).catch(() => { stopped = true; });
  return { time, known, isCurrent, now: () => BigInt(stopped ? clock() : latest), end: () => { over = true; } };
}

const publicServers = () => mainnetRpcUrls.map(url => new rpc.Server(url, { timeout: 15_000 }));

// Requests that are still open after the answer are cancelled with this.
function cancellable(servers: Server[]) {
  let cancel = () => {};
  for (const { httpClient } of servers) {
    const before = cancel;
    httpClient.defaults.cancelToken = new httpClient.CancelToken(stop => { cancel = () => { before(); stop(); }; });
  }
  return () => cancel();
}

// Asks all servers at once and shows the newest price, because one whose ledger has stopped can be the fastest.
// Never rejects. A source that no server could read says so and leaves the others alone.
export async function loadUstry(servers: Server[] = publicServers()): Promise<MainnetUstry> {
  const cancel = cancellable(servers), mainnet = network(servers);
  const load = async (source: Source): Promise<MainnetUstry[SourceKey]> => {
    const found: Reading[] = [];
    let empty = false;
    const reads = servers.map(async server => {
      const reading = await readSource(source, simulator(server)).catch(error => {
        if (error instanceof NoPrice) return null;
        throw error;
      });
      // Read after the price, so that the ledger is not behind it.
      const ledger = await mainnet.time(server);
      if (reading) found.push(reading);
      else empty = true;
      await mainnet.known;
      if (!mainnet.isCurrent(ledger) || (reading && problem(source, reading, mainnet.now()) === "stale")) {
        throw new Error("Another server may have a newer price");
      }
    });
    const all = Promise.allSettled(reads);
    await Promise.race([all, Promise.any(reads).then(() => pause(graceMs), () => all)]);
    // Judged by the newest ledger of all servers, so a later one also gives the truer age.
    const now = mainnet.now(), best = newest(source, found, now);
    if (!best) {
      return { ok: false, empty, reason: `${source.name} is not available: ${empty ? "its contract on mainnet returns no price" : "no public mainnet server returned a usable price"}` };
    }
    const { maxAgeSecs, ...shown } = source;
    return { ok: true, value: {
      ...shown, url: "https://stellar.expert/explorer/public/contract/" + source.contract, price: usd(best.price), raw: best.price,
      timestamp: Number(best.timestamp), ageSecs: Number(now - best.timestamp), stale: problem(source, best, now) === "stale",
    } };
  };
  const [market, redStone, publishedValue] = await Promise.all([sources.market, sources.redStone, sources.publishedValue].map(load));
  mainnet.end();
  cancel();
  return { market, redStone, publishedValue };
}
