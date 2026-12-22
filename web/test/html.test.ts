import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { proof, txLink } from "../src/ui/html";

it("links only a real transaction hash", () => {
  const hash = "ab".repeat(32), hostile = '"><img src=x onerror=alert(1)>';
  expect(txLink(hash, "Step")).toContain(`/tx/${hash}"`);
  expect(txLink(hostile, "Step")).toBe("");
  expect(proof("<b>deferred", hostile)).toBe("&lt;b&gt;deferred");
});

it("names the Node version the demo needs before it installs anything", () => {
  const old = "data:text/javascript,Object.defineProperty(process,'versions',{value:{node:'18.20.4'}})";
  const demo = fileURLToPath(new URL("../scripts/demo.mjs", import.meta.url));
  // Without npm on the PATH a demo that goes on cannot install, build or serve.
  const { status, stderr } = spawnSync(process.execPath, ["--import", old, demo], { encoding: "utf8", env: { PATH: "" }, timeout: 20_000 });
  expect(status).toBe(1);
  expect(stderr.trim()).toBe("The dashboard needs Node 22.12.0 or newer. This is Node 18.20.4.");
});
