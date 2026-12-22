import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/tx-times.mjs", import.meta.url));

it("skips a saved hash that never reached the network and stops on any other failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "tx-times-"));
  let status = 404;
  const server = createServer((request, response) => {
    if (request.url!.endsWith("/lost")) response.writeHead(status).end();
    else response.end(JSON.stringify({ ledger: 7, created_at: "2026-12-22T00:00:00Z", successful: !request.url!.endsWith("/refused") }));
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    for (const dir of ["web/scripts", "web/src/data", "runs", "deployments"]) mkdirSync(join(root, dir), { recursive: true });
    cpSync(script, join(root, "web/scripts/tx-times.mjs"));
    writeFileSync(join(root, "runs/a.json"), JSON.stringify({ transactions: [{ hash: "sent" }, { hash: "refused" }] }));
    writeFileSync(join(root, "deployments/testnet.json"),
      JSON.stringify({ horizonUrl: `http://127.0.0.1:${port}`, blend: { setup: [{ hash: "lost" }] } }));
    const run = () => promisify(execFile)(process.execPath, [join(root, "web/scripts/tx-times.mjs")]);
    expect((await run()).stderr).toContain("Horizon does not know lost");
    const out = join(root, "web/src/data/tx-times.json");
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
      sent: { ledger: 7, ts: 1797897600 }, refused: { ledger: 7, ts: 1797897600, failed: true } });
    status = 503;
    await expect(run()).rejects.toThrow("Horizon answered 503 for lost");
  } finally {
    server.close();
    rmSync(root, { recursive: true });
  }
}, 20_000);
