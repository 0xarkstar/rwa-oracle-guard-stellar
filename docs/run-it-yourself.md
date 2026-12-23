# Run it yourself

This deploys a second copy of the earlier parts on Stellar testnet with your own keys. The [lending desk](evidence.md#the-lending-desk) has a command of its own, `npm --prefix scripts run desk`, which these steps do not cover. To look at the published deployment instead, use `npm run demo` or `npm --prefix scripts run status`, which need no key. Neither does [an attack on the price playground](evidence.md#price-playground).

Run every command from the repository root. Steps 2 to 7 sign and submit testnet transactions. No real funds are involved, because Friendbot supplies the testnet XLM.

## 1. Install the tools

- Node.js 22.12 or newer with npm.
- Rust through rustup. [`rust-toolchain.toml`](../rust-toolchain.toml) selects version 1.94.1 and the `wasm32v1-none` target.
- Stellar CLI 30.1.0, which finishes the contract files for deployment. This installs it inside the repository:

```sh
cargo install --locked stellar-cli --version '=30.1.0' --root .tools
export PATH="$PWD/.tools/bin:$PATH"
npm --prefix scripts ci
npm --prefix agent ci
npm --prefix x402 ci
```

## 2. Create your accounts and tokens

**This rewrites `deployments/testnet.json`, a tracked file.** It holds the addresses of the published deployment, which the dashboard and the status command read. Without your own matching keys, `bootstrap` therefore stops before it sends anything. The flag tells it to go ahead:

```sh
npm --prefix scripts run bootstrap -- --replace-deployment
```

It ends with `deployments/testnet.json deployed`. Your ten role keys are now in `.keys/testnet.json` as plain text. Git ignores that file. Never share it or use its keys outside testnet. If the command stops halfway, run it again. It continues with the same keys.

To go back to the published addresses later, keep a copy of your version and run `git checkout deployments/testnet.json`. Do not commit your version. Some tests need the published file and fail while yours is in place:

- `scripts/test/blend.test.ts`, `scripts/test/blendNav.test.ts` and `scripts/test/blendReadme.test.ts`
- `web/test/blendHero.test.ts`, `web/test/blendReplay.test.ts`, `web/test/brokenHero.test.ts`, `web/test/brokenRecord.test.ts`, `web/test/hero.test.ts`, `web/test/live.test.ts`, `web/test/navReplay.test.ts`, `web/test/playground.test.ts` and `web/test/replay.test.ts`
- `agent/test/agent.test.ts` and `agent/test/guard.test.ts`, only until you have finished step 3

## 3. Deploy the contracts

```sh
npm --prefix scripts run deploy -- --dry-run
npm --prefix scripts run deploy
npm --prefix scripts run status
```

The first command only prints the plan. The second builds and deploys the contracts, adds their addresses to `deployments/testnet.json` and opens the example markets. After an interruption, run it again without `--force`. [scripts/README.md](../scripts/README.md#bootstrap-and-deploy) covers recovery.

## 4. Run the agent

```sh
npm --prefix agent run once
npm --prefix agent run report
```

One pass refreshes the feeds and the guard and checks for anything to challenge. It prints nothing if all goes well and can take more than a minute. The report summarises its journal in `agent/state/events.jsonl`. `npm --prefix agent run demo:loop` repeats passes and also renews the demo trades and NAVs, which the guard needs to stay `NORMAL`.

Stop every agent loop before the next two steps, because it writes to the same feeds.

## 5. Replay an attack

```sh
npm --prefix scripts run attack -- thin-pump --dry-run
npm --prefix scripts run attack -- thin-pump
```

The other scenarios are `stale-nav`, `stolen-nav-key`, `stolen-attester-key`, `issuer-freeze` and `weekend-fx`. The published replays took 18 to 25 minutes each, except `weekend-fx`, which only reads. A complete run writes `runs/<scenario>-<time>.json` and replaces that scenario's line in [evidence.md](evidence.md#transactions). The tables there are written by hand and stay as they are.

## 6. Repeat the Blend attack

```sh
npm --prefix scripts run blend -- setup
npm --prefix scripts run blend -- attack
```

Setup creates two pools and buys 200 CETES with testnet XLM from a small sandbox pool. **On 2026-12-22 that pool held only about 92 CETES, so setup stops at this purchase until the pool is refilled.** `npm --prefix scripts run blend -- setup --dry-run` prints the steps without sending anything. The attack takes about 14 minutes and leaves loans in both pools. For another run, create a new pair with `setup --fresh`. Read [the notes on Blend](../scripts/README.md#blend-pools) first.

For the comparison with three pools, continue on a weekday between 13:30 and 19:30 UTC, because the run needs the token's market to stay open for half an hour:

```sh
npm --prefix scripts run blend -- nav-setup
npm --prefix scripts run blend -- nav-attack
```

This setup needs 300 CETES. It first collects what the earlier steps left with your accounts and buys the rest from the same small sandbox pool. If the attack is interrupted, `npm --prefix scripts run blend -- nav-restore` sets the market and both feeds back.

A complete run writes `runs/blend-nav-<time>.json`. This command puts it into the README and [evidence.md](evidence.md#three-pools), and `scripts/test/blendReadme.test.ts` fails until you have run it:

```sh
npm --prefix scripts run readme -- runs/blend-nav-<time>.json
```

## 7. Buy a signal over x402

In one terminal, start the server. It adds a facilitator key to `.keys/testnet.json` and funds that account.

```sh
npm --prefix x402 start
```

In a second terminal, ask without paying, then pay:

```sh
curl -i http://127.0.0.1:4020/v1/signal/tUSTRY
npm --prefix x402 run client
```

The first request returns HTTP 402 with the price. The client pays $0.01 and prints the transaction hash and the signal. [x402/README.md](../x402/README.md) explains the offer.
