# rwa-oracle-guard

Oracle guard for Stellar RWA tokens (Soroban), built for Stellar Hacks: Full Orbit (DoraHacks).

- Tier: prototype (hackathon, testnet only). No mainnet deployment, no real funds.
- Production: none. Deployments are to Stellar testnet only.
- Hackathon rule: only work done after 2026-12-14 counts; judges build and run the repo as of the deadline. README must state exactly how to build/run and which parts are mocked.
- Secrets: never commit secret keys. Testnet identities live in the stellar CLI config outside the repo or in `.stellar/` (gitignored). Use `.env.example` for names only.
- Layout (planned): `contracts/` (Soroban workspace: guard, challenge, examples), `agent/` (watcher agent, TypeScript), `x402/` (paid signal API), `web/` (dashboard), `scripts/` (deploy and attack scenarios).
- Checks: `.agents/checks.json`.
- HANDOFF.md is local only (gitignored).
