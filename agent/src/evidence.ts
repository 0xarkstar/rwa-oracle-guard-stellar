import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import type { Finding } from "./detect.js";
import type { Asset } from "./wire.js";

export function canonical(value: unknown) {
  return JSON.stringify(value, (_, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]]));
    }
    return v;
  });
}

const templates = {
  LiveStateMismatch: "The live guard state is stricter than the stored round.",
  ThinMarket: "The SDEX price moved beyond the threshold on low trading volume or with few participants.",
  WashTrading: "The trades show a self-cross or circular trading that moved the price.",
  FalseSnapshot: "The posted liquidity figures differ from Horizon beyond the configured tolerance.",
  NavMisreport: "The published NAV changed by more than elapsed accrual plus tolerance.",
};

export async function explain(finding: Finding, env = process.env) {
  const fallback = templates[finding.kind];
  if (!env.ANTHROPIC_API_KEY) return fallback;
  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01",
        "x-api-key": env.ANTHROPIC_API_KEY },
      body: JSON.stringify({
        model: env.AGENT_LLM_MODEL || "claude-haiku-5-5", max_tokens: 200,
        system: "Explain this evidence in plain English in at most 80 words. Amounts and prices have 14 decimals.",
        messages: [{ role: "user", content: canonical(finding) }],
      }),
    });
    if (response.ok) {
      const { content } = await response.json() as { content: { text?: string }[] };
      const text = content.find(block => block.text)?.text?.trim();
      if (text && !text.includes(env.ANTHROPIC_API_KEY)) return text.split(/\s+/).slice(0, 80).join(" ");
    }
  } catch {
    // Explanation is optional even when the service is unavailable.
  }
  return fallback;
}

export async function evidence(root: URL, asset: Asset, finding: Finding) {
  const data = { asset, ...finding };
  const hash = createHash("sha256").update(canonical(data)).digest("hex");
  const file = new URL(`evidence/${hash}.json`, root);
  if (!existsSync(file)) {
    const explanation = await explain(finding);
    writeFileSync(file, canonical({ evidence: data, explanation }) + "\n");
  }
  return { kind: finding.kind, hash };
}
