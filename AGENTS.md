# rwa-oracle-guard

Oracle guard for Stellar RWA tokens (Soroban), built for Stellar Hacks: Full Orbit (DoraHacks). [README.md](README.md) explains what it does.

- Tier: prototype (testnet only). Not audited, no mainnet deployment, no real funds.
- Contracts are deployed to Stellar testnet only. The dashboard is published on GitHub Pages ([pages.yml](.github/workflows/pages.yml)), and a scheduled job refreshes the testnet feeds ([keeper.yml](.github/workflows/keeper.yml)).
- Keep README.md exact about how to build and run the project and which parts are mocked.
- Secrets: never commit secret keys. Testnet role keys live in `.keys/testnet.json` (gitignored).

## Layout

| Path | Contents |
| --- | --- |
| [`contracts/`](contracts/README.md) | Soroban workspace in Rust: guard, challenge, three example consumers, price playground and mock feeds |
| [`agent/`](agent/README.md) | Watcher that refreshes prices and files challenges, and the operator of the demo accounts (TypeScript) |
| [`scripts/`](scripts/README.md) | Bootstrap, deployment, status, attack replays and lending pools |
| [`x402/`](x402/README.md) | Paid signal API and client |
| `web/` | Dashboard |
| `shared/` | TypeScript used by more than one of the packages |
| `deployments/`, `runs/` | Published testnet addresses and run records |
| `docs/` | [Evidence](docs/evidence.md), [running your own copy](docs/run-it-yourself.md), [Rust advisories](docs/rust-advisories.md) |

## Run

Use Node.js 22.12 or newer and npm, from the repository root. These commands need no key.

```sh
npm run demo                        # build the dashboard and serve it locally
npm --prefix scripts ci
npm --prefix agent ci               # the scripts import code from agent/
npm --prefix scripts run status     # read the deployed contracts
```

`npm --prefix scripts run playground -- attack 10` sends one testnet transaction from a new throwaway account and needs no key. [docs/run-it-yourself.md](docs/run-it-yourself.md) shows how to create your own keys and deployment for the agent, the attack replays, the lending pools and the x402 server.

## Test

```sh
npm --prefix agent ci && npm --prefix scripts ci && npm --prefix x402 ci && npm --prefix web ci
npm --prefix agent test && npm --prefix agent run typecheck
npm --prefix scripts test && npm --prefix scripts run typecheck
npm --prefix x402 test && npm --prefix x402 run typecheck
npm --prefix web test && npm --prefix web run typecheck && npm --prefix web run build
npm --prefix web run render         # measures the built page, needs Chrome or Chromium
```

The contracts need Rust through rustup. [`rust-toolchain.toml`](rust-toolchain.toml) pins the version and the Wasm target.

```sh
cargo test --manifest-path contracts/Cargo.toml
sh contracts/check-wasm-size.sh     # release build and size limit
```

The full list of checks is in [`.agents/checks.json`](.agents/checks.json). CI runs it on every push and pull request.
