// Builds the dashboard and serves it on this machine. It reads testnet and needs no key.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { engines } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const needed = engines.node.replace(">=", ""), numbers = version => version.split(".").map(Number);
const [[major, minor], [wantedMajor, wantedMinor]] = [numbers(process.versions.node), numbers(needed)];
if (major < wantedMajor || (major === wantedMajor && minor < wantedMinor)) {
  console.error(`The dashboard needs Node ${needed} or newer. This is Node ${process.versions.node}.`);
  process.exit(1);
}

const cwd = fileURLToPath(new URL("..", import.meta.url));
function npm(...args) {
  // npm is a .cmd file on Windows and needs a shell there.
  const { status, signal } = spawnSync("npm", args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  // Ctrl+C is the normal way to stop the server.
  if (signal === "SIGINT") process.exit(0);
  if (status !== 0) process.exit(status ?? 1);
}
// npm writes this file last, so a broken install is done again.
if (!existsSync(new URL("../node_modules/.package-lock.json", import.meta.url))) npm("ci");
npm("run", "build");
console.log("\nOpen the Local address below. Stop with Ctrl+C.");
npm("run", "preview");
