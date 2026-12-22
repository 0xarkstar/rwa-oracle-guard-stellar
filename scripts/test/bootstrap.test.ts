import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Testnet from "../src/testnet.js";

const root = pathToFileURL(mkdtempSync(tmpdir() + "/bootstrap-") + "/");
const deploymentFile = new URL("testnet.json", root);
const keyFile = new URL("keys.json", root);
const { deployment, keyRoles, ...testnet } = await vi.importActual<typeof Testnet>("../src/testnet.js");
const newKeys = () => Object.fromEntries(keyRoles.map(role => [role, Keypair.random()])) as Testnet.Keys;
const published = { ...deployment(newKeys(), "deployed"), contracts: { guard: "published" } };
const fundedAccount = vi.fn(async () => { throw new Error("network reached"); });
const loadKeys = vi.fn();
const argv = process.argv;
let errors: string;

beforeEach(() => {
  errors = "";
  vi.resetModules();
  vi.doMock("../src/testnet.js", () => ({ ...testnet, deployment, keyRoles, deploymentFile, keyFile, loadKeys, fundedAccount }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((...line) => { errors += line.join(" "); });
  writeFileSync(deploymentFile, JSON.stringify(published));
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  loadKeys.mockReset();
  fundedAccount.mockClear();
  rmSync(keyFile, { force: true });
});
afterAll(() => rmSync(root, { recursive: true }));

async function bootstrap(...args: string[]) {
  process.argv = ["node", "bootstrap", ...args];
  await import("../src/bootstrap.js");
  await vi.waitFor(() => expect(errors).not.toBe(""));
  expect(process.exitCode).toBe(1);
  expect(JSON.parse(readFileSync(deploymentFile, "utf8"))).toEqual(published);
}

it("keeps the published deployment and creates no keys on a fresh checkout", async () => {
  await bootstrap();
  expect(errors).toContain("--replace-deployment");
  expect(loadKeys).not.toHaveBeenCalled();
});

it("refuses local keys that do not match the published deployment before any transaction", async () => {
  writeFileSync(keyFile, "{}");
  loadKeys.mockReturnValue(newKeys());
  await bootstrap();
  expect(errors).toContain("--replace-deployment");
  expect(fundedAccount).not.toHaveBeenCalled();
});

it("continues with other keys when the flag is given", async () => {
  loadKeys.mockReturnValue(newKeys());
  await bootstrap("--replace-deployment");
  expect(errors).toContain("network reached");
});

it("continues without the flag when the keys match", async () => {
  const keys = newKeys();
  published.publicKeys = deployment(keys, "deployed").publicKeys;
  writeFileSync(deploymentFile, JSON.stringify(published));
  writeFileSync(keyFile, "{}");
  loadKeys.mockReturnValue(keys);
  await bootstrap();
  expect(errors).toContain("network reached");
});
