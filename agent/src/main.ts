import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { rpc } from "@stellar/stellar-sdk";
import { Client } from "./client.js";
import { deployment, keys, operatorKeys, settings, SetupError } from "./config.js";
import { observe, sync } from "./desk.js";
import { mirror } from "./mirror.js";
import { operate } from "./operator.js";
import { pass } from "./run.js";
import { Journal, summary } from "./state.js";

async function main() {
  const { positionals: [mode], values } = parseArgs({ allowPositionals: true, options: {
    operator: { type: "boolean" }, minutes: { type: "string" },
  } });
  const minutes = Number(values.minutes ?? Infinity);
  if (!(minutes > 0)) throw new SetupError("Invalid --minutes");
  const deadline = Date.now() + minutes * 60_000;
  const journal = new Journal(new URL("../", import.meta.url));
  if (mode === "report") {
    console.log(JSON.stringify(summary(journal.events)));
    return;
  }
  const ids = deployment();
  const client = new Client(new rpc.Server(ids.rpcUrl), ids, keys());
  const operator = values.operator && operatorKeys();
  const options = settings();
  do {
    const start = Date.now();
    if (operator && !await operate(client, journal, operator)) {
      console.error("Operator step failed. See agent/state/events.jsonl");
    }
    try {
      await pass(client, journal, options);
    } catch {
      journal.log({ role: "keeper", action: "pass" }, "error");
      console.error("Agent pass incomplete. See agent/state/events.jsonl");
      if (mode !== "loop") process.exitCode = 1;
    }
    if (!await mirror(client, journal)) {
      console.error("USTRY mirror incomplete. See agent/state/events.jsonl");
    }
    if (!await sync(client, journal)) {
      console.error("Desk sync failed. See agent/state/events.jsonl");
    }
    // Last, so that the clock sees the newest price.
    if (!await observe(client, journal)) {
      console.error("Observation failed. See agent/state/events.jsonl");
    }
    if (mode !== "loop") break;
    const next = Math.max(start + 60_000, Date.now());
    if (next >= deadline) break;
    await wait(next - Date.now());
  } while (true);
}

main().catch(error => {
  console.error(error instanceof SetupError ? error.message : "Agent startup failed");
  process.exitCode = 1;
});
