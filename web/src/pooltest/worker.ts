import { NoAnswer } from "./chain";
import { replayFebruary } from "./february";
import type { FromWorker, Order } from "./messages";
import { testOurs } from "./ours";
import { comparingPool, mainnetWorld, testnetWorld } from "./parts";
import { NotAPool, NotTested, readPool, whyNot } from "./pool";
import { mainTest, moreTest, type Main } from "./tests";

// The test in its own thread, so that the page keeps answering. It ends when the page closes the worker.
const tell = (message: FromWorker) => postMessage(message);

async function testPool(id: string) {
  const pool = await readPool(id, mainnetWorld()), tokens = pool.reserves.filter(r => r.lends > 0);
  tell({ type: "pool", pool: { id, name: pool.name, status: pool.status, time: pool.at.time, seq: pool.at.seq, tokens: tokens.map(({ id, symbol, usd }) => ({ id, symbol, usd })) } });
  const mains: (Main | null)[] = [];
  for (const [i, token] of tokens.entries()) {
    const main = await mainTest(pool, token);
    mains.push("value" in main ? main.value : null);
    tell({ type: "main", i, main });
  }
  for (const [i, token] of tokens.entries()) {
    const main = mains[i];
    if (main) tell({ type: "more", i, more: await moreTest(pool, token, main) });
  }
}

const orders = {
  pool: (order: Order) => testPool((order as { id: string }).id),
  february: async () => tell({ type: "february", february: await replayFebruary(mainnetWorld()) }),
  ours: async () => tell({ type: "ours", ours: await testOurs(testnetWorld(), comparingPool) }),
};
onmessage = async ({ data }: MessageEvent<Order>) => {
  try {
    await orders[data.test](data);
    tell({ type: "done" });
  } catch (e) {
    tell(e instanceof NoAnswer ? { type: "failed", why: "server" } : e instanceof NotAPool ? { type: "failed", why: "address", text: e.message }
      : { type: "failed", why: "test", text: e instanceof NotTested ? e.message : whyNot(e) });
  }
};
