import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Asset, Keypair, Networks } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it } from "vitest";
import { deployment, loadKey } from "../src/config.js";

let dir: string;
let file: URL;
beforeEach(() => {
  dir = mkdtempSync(tmpdir() + "/x402-config-");
  file = pathToFileURL(dir + "/fixture.json");
});
afterEach(() => rmSync(dir, { recursive: true }));

it("requires deployment and accepts both deployed and top-level guard IDs", () => {
  expect(() => deployment(file)).toThrow("deployments/testnet.json");
  const issuer = Keypair.random().publicKey();
  const id = (code: string) => new Asset(code, issuer).contractId(Networks.TESTNET);
  const data = {
    networkPassphrase: Networks.TESTNET, publicKeys: { distributor: issuer },
    assets: { tUSDC: { sacId: id("tUSDC") }, tUSTRY: { sacId: id("tUSTRY") } },
  };
  writeFileSync(file, JSON.stringify(data));
  expect(() => deployment(file)).toThrow("guard");
  const guard = id("GUARD");
  for (const extra of [{ guard }, { contracts: { guard } }]) {
    writeFileSync(file, JSON.stringify({ ...data, ...extra }));
    expect(deployment(file)).toEqual({ guard, distributor: issuer, tUSDC: id("tUSDC"), tUSTRY: id("tUSTRY") });
  }
  writeFileSync(file, JSON.stringify({ ...data, guard, assets: {} }));
  expect(() => deployment(file)).toThrow("tUSTRY");
});

it("adds the facilitator once and preserves the bootstrap agent", () => {
  const agent = Keypair.random();
  writeFileSync(file, JSON.stringify({ agent: agent.secret() }), { mode: 0o600 });
  const facilitator = loadKey("facilitator", file).publicKey();
  expect(loadKey("facilitator", file).publicKey()).toBe(facilitator);
  expect(loadKey("agent", file).publicKey()).toBe(agent.publicKey());
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it("reports only the role when a key file is malformed", () => {
  writeFileSync(file, "invalid fixture");
  expect(() => loadKey("agent", file)).toThrow(/^Check .keys\/testnet.json and testnet bootstrap for role agent$/);
});
