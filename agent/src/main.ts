import { setTimeout as wait } from "node:timers/promises";
import { rpc } from "@stellar/stellar-sdk";
import { Client } from "./client.js";
import { deployment, keys, settings, SetupError } from "./config.js";
import { pass } from "./run.js";
import { Journal, summary } from "./state.js";

async function main() {
  const mode = process.argv[2];
  const journal = new Journal(new URL("../", import.meta.url));
  if (mode === "report") {
    console.log(JSON.stringify(summary(journal.events)));
    return;
  }
  const ids = deployment();
  const client = new Client(new rpc.Server(ids.rpcUrl), ids, keys());
  const options = settings();
  do {
    const start = Date.now();
    try {
      await pass(client, journal, options);
    } catch {
      journal.log({ role: "keeper", action: "pass" }, "error");
      console.error("Agent pass incomplete. See agent/state/events.jsonl");
      if (mode !== "loop") process.exitCode = 1;
    }
    if (mode !== "loop") break;
    await wait(Math.max(0, start + 60_000 - Date.now()));
  } while (true);
}

main().catch(error => {
  console.error(error instanceof SetupError ? error.message : "Agent startup failed");
  process.exitCode = 1;
});
