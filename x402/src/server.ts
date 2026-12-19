import { app } from "./app.js";
import { deployment, fundedFacilitator, SetupError } from "./config.js";
import { guard } from "./guard.js";
import { dollars, payments } from "./payments.js";

async function main() {
  const ids = deployment();
  const prices = {
    signal: dollars(process.env.SIGNAL_USD ?? "0.01"),
    evidence: dollars(process.env.EVIDENCE_USD ?? "0.05"),
  };
  if (prices.evidence <= prices.signal) throw new SetupError("EVIDENCE_USD must exceed SIGNAL_USD");
  const key = await fundedFacilitator();
  const server = await payments(key.secret());
  app(ids, guard(ids), server, prices).listen(4020, "127.0.0.1", error => {
    if (error) {
      console.error("Cannot listen on 127.0.0.1:4020");
      process.exitCode = 1;
      return;
    }
    console.log("Signal API listening on http://127.0.0.1:4020");
  });
}

main().catch(error => {
  console.error(error instanceof SetupError ? error.message : "Payment server initialization failed");
  process.exitCode = 1;
});
