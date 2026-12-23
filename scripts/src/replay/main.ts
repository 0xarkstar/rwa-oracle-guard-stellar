import { report } from "./report.js";
import { loadYear } from "./year.js";

try {
  console.log(report(loadYear()));
} catch (error) {
  console.error("Replay failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
