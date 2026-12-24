import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { Networks, rpc } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import type { Moment, World } from "../src/pooltest/chain";
import { testOurs } from "../src/pooltest/ours";
import { comparingPool, mainnetWorld, testnetWorld } from "../src/pooltest/parts";
import { readPool, stellar } from "../src/pooltest/pool";
import { mainTest, moreTest } from "../src/pooltest/tests";
import { field, show } from "../src/pooltest/values";

// Read-only calls to public servers. The other tests need no network.
// POOL_LIVE=1 npm --prefix web test -- pooltest.live --disable-console-intercept
const live = it.runIf(process.env.POOL_LIVE), record = it.runIf(process.env.POOL_RECORD);
const pools = {
  "Fixed v2.1": "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO", YieldBlox: "CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS",
  Etherfuse: "CDMAVJPFXPADND3YRL4BSM3AKZWCTFMX27GLLXCML3PD62HEQS5FPVAI", YieldBlent: "CAUTPSQDAJEUV5XEU3EXFVYRGDJLEJGVTFJCFZCSPTDCREAMZ573VF4D",
  "Precept USPC": "CAQUAPB65UWMBBXGLANN7PCJ5XI6W2RKNMP6EAD3BIWD2RYEU6G755NZ", "Precept XLM": "CDOU4OEOBWACSNAH7T72IAR4JXJDNS4ZFVHT7TWILVKVBOR3DZT3VSK2",
  Orbit: "CAE7QVOMBLZ53CDRGK3UNRRHG5EZ5NQA7HHTFASEMYBWHG6MDFZTYHXC",
};

// The host against the network's own simulation: every token's price, as the pool's oracle gives it.
live("answers like the network for every token of seven pools", { timeout: 600_000 }, async () => {
  const count = { same: 0, clock: 0, different: 0 };
  for (const [name, id] of Object.entries(pools)) {
    let left: string[] | undefined;
    // A feed can store a round between our read and the network's answer. What differs is read once more.
    for (let round = 0; round < 3 && (!left || left.length); round++) {
      const world = mainnetWorld(), pool = await readPool(id, world), again: string[] = [];
      for (const token of pool.reserves.filter(r => !left || left.includes(r.id))) {
        const run = await world.run(pool.at, h => h.call(pool.oracle, "lastprice", [stellar(token.id)]));
        const ours = run.ok ? run.v : null, theirs = await world.simulate(pool.oracle, "lastprice", [stellar(token.id)]);
        if ((ours && show(ours)) === (theirs && show(theirs))) count.same++;
        // A fixed price carries the time of the call, and the network was asked a moment later.
        else if (!token.sources.length && ours && theirs && show(field(ours, "price")!) === show(field(theirs, "price")!)) count.clock++;
        else {
          again.push(token.id);
          console.log(name, token.symbol, ours && show(ours), theirs && show(theirs));
        }
      }
      left = again;
    }
    count.different += left!.length;
  }
  console.log(new Date().toISOString(), count);
  expect(count.different).toBe(0);
  expect(count.same + count.clock).toBeGreaterThanOrEqual(34);
});

// How many collateral tokens have a limit, and what a second false price does to them.
live("counts the limits of seven pools", { timeout: 900_000 }, async () => {
  for (const [name, id] of Object.entries(pools)) {
    const world = mainnetWorld(), pool = await readPool(id, world);
    console.log(name, `status ${pool.status}, ledger ${pool.at.seq}, ${new Date(pool.at.time * 1000).toISOString()}`);
    for (const token of pool.reserves.filter(r => r.lends > 0)) {
      const main = await mainTest(pool, token);
      console.log(" ", token.symbol, JSON.stringify(main));
      // Every price contract accepts some rise in one step. None would mean that we measured it wrongly.
      if ("value" in main && main.value.limit) expect(main.value.limit.measured ?? 1).toBeGreaterThan(0.001);
    }
  }
});

// The recorded inputs of the tests without a network: POOL_RECORD=1.
async function save(name: string, pool: string, world: World, at: Moment, server: rpc.Server) {
  const code: Record<string, string> = {};
  for (const [c, id] of world.codeOf) if (id) code[id] ??= Buffer.from(await server.getContractWasmByContractId(c)).toString("base64");
  writeFileSync(new URL(`./fixtures/${name}.json.gz`, import.meta.url), gzipSync(JSON.stringify({ at, pool, ...world.dump(), code }), { level: 9 }));
}
record.each([["ten-tokens", pools.YieldBlent], ["circuit-breaker", pools["Precept XLM"]]])("records %s", { timeout: 600_000 }, async (file, id) => {
  const world = mainnetWorld(), pool = await readPool(id, world);
  for (const token of pool.reserves.filter(r => r.lends > 0)) {
    const main = await mainTest(pool, token);
    if ("value" in main) await moreTest(pool, token, main.value);
  }
  await save(file, pool.id, world, pool.at, new rpc.Server("https://mainnet.sorobanrpc.com"));
});
record("records our comparing pool", { timeout: 600_000 }, async () => {
  const world = testnetWorld(), at = await world.now();
  world.now = async () => at;
  await testOurs(world, comparingPool);
  await save("comparing-pool", comparingPool.pool, world, at, new rpc.Server("https://soroban-testnet.stellar.org", {}));
});
