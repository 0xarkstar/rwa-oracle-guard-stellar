# Stellar testnet demo

Run from the repository root with Node.js 22.12 or later and npm. The scripts
run through tsx. No TypeScript build is required.

```sh
npm --prefix scripts ci
npm --prefix scripts run deploy -- --dry-run
```

The dry run prints the plan offline without reading keys, building, signing
or submitting. For deployment, install Rust via rustup and install Stellar CLI
30.1.0 locally. The repository pins Rust 1.94.1 and the wasm32v1-none target.

```sh
cargo install --locked stellar-cli --version '=30.1.0' --root .tools
export PATH="$PWD/.tools/bin:$PATH"
stellar --version
```

## Bootstrap and deploy

On a fresh checkout, bootstrap once to create a dedicated testnet issuer,
accounts, demo market and Stellar Asset Contracts (SACs). Both bootstrap and
deploy sign and submit testnet transactions. Keep the local keys to reuse a demo.

```sh
npm --prefix scripts run bootstrap
npm --prefix scripts run deploy
npm --prefix scripts run status
npm --prefix scripts run --silent status -- --json
npm --prefix scripts run --silent snapshot
```

- Bootstrap stores ten plaintext role keys in the ignored `.keys/testnet.json`.
  Never share or commit it. Friendbot funds missing accounts. The admin, guardian
  and second NAV publisher only need XLM. With an existing eight-role deployment,
  run deploy directly. It adds and funds `guardian` and `navPublisher2`, then
  replaces the legacy contracts and markets.
- `npm --prefix scripts run bootstrap -- --prepare-only` creates keys and
  calculates addresses offline. It records `prepared` and refuses to overwrite a
  deployed configuration. Bootstrap records `deployed` once both SACs exist.
- Deploy checks local role addresses and SAC IDs before running the following
  build. To reuse CLI-finalized guard, challenge, prediction_market, mocks,
  perp_lite and option_lite Wasm files, append
  `-- --wasm-dir contracts/target/stellar` to the deploy command.
  Raw Cargo artifacts still need contract spec finalization.

```sh
stellar contract build --manifest-path contracts/Cargo.toml --locked --out-dir contracts/target/stellar
```

The admin deploys the guard with a separate guardian and a 300-second delay,
then initializes the challenge with tUSDC and registers all three assets.
Setup changes take effect immediately. Calling `finalize_setup` ends setup
before any snapshot or NAV submission. The distributor funds the challenge pool
with 50 mock tUSDC. The base bond is 10 and the reward is 5. The agent refreshes
each asset during deployment.

`deployments/testnet.json` contains public keys, network and asset metadata,
and the five IDs under `contracts` (`guard`, `challenge`, `predictionMarket`,
`sdexFeed`, `secondaryFeed`). The `markets` object holds decimal string IDs
`guard` and `naive` and Unix seconds `closeTs` and `expiryTs`.

The distributor administers two tUSTRY consumers. Each pairs the guard
with a naive Sep40Only market or series reading `sdexFeed` directly.
`consumers.perpLite` and `consumers.optionLite` are contract IDs.

- `consumers.perpMarkets` holds the `guard` and `naive` market IDs. Each
  vault starts with 200 tUSDC from the distributor. Maximum leverage is
  10×, maintenance margin is 9% and the liquidation fee is 0.5%.
- `consumers.optionSeries` holds the `guard` and `naive` series IDs and
  `expiryTs`. Calls strike at USD 1.01 with a 0.001 tUSDC premium and a
  0.10 tUSDC payout cap per unit. The distributor posts 10 tUSDC for
  100 units per series at creation.

If the five existing contracts match and consumers are missing, deploy
adds the consumers with a fresh option expiry and keeps the prediction
markets. A repeated deploy verifies all seven code hashes and reuses the
completed deployment. Use `npm --prefix scripts run deploy -- --force` to
replace a changed or missing deployment. Old instances stay on-chain.
After interruption rerun deploy **without** `--force` to resume from `pending`.
A recorded transaction is checked by hash. After expiry, an unknown transaction
can be retried when its account sequence is still unused. A consumed sequence
with an unknown outcome or a legacy hash without expiry and sequence requires
reconciliation to avoid duplicate funding or market creation.

## Soroban write budgets

On 2026-12-19 the failed testnet refresh was CETES (`f859d454…`, ledger
6336809). RPC diagnostics recorded 1,684 write bytes against 1,536 declared,
5,765,943 of 6,265,646 instructions and zero disk reads. Crossing 19:15 UTC
appended a 148-byte round instead of replacing the last one. The successful
CETES retry (`49821e2f…`) grew `History` from 312 to 460 bytes and paid
873,936 stroops in rent. XLM succeeded (`6d56a561…`, 1,560 write bytes).
Read-only XLM simulations at ledgers 6336868 and 6336869 reproduced the
next five-minute boundary. Only `History` grew, raising writes from 1,560 to
1,708 bytes with the same footprint (18 read-only, 6 writable), zero disk
read bytes and 6,196,112 then 6,193,890 instructions. Scripts and the agent
reserve 1,000,000 extra stroops for rent on writes and add 20% to the
resource fee, instructions, disk read bytes and write bytes, rounding up
and respecting testnet resource limits. On `invokeHostFunctionResourceLimitExceeded`
they reload the account, simulate again and retry once with 50% headroom.

## Fresh prediction markets and calls

```sh
npm --prefix scripts run deploy -- --markets --expiry-mins 15
```

This verifies the existing contracts and creates two prediction markets
and two call series with a shared expiry. It preserves the perp markets,
vaults and challenge pool. Each refresh locks another 20 tUSDC of writer
collateral. All four IDs are published together. Previous markets and series
remain on-chain. If a partial call pair expires before resumption, deploy
prints the orphaned series ID for separate settlement and reclaim.
Use a positive whole number of minutes (default 180) for a
new deployment or pair. Expiry rounds up to the next 300-second boundary.
Betting closes ten minutes before expiry, or half the requested duration
before expiry for durations under 20 minutes. The settlement window is 900
seconds and the maximum deferral is 3,600 seconds.

The Guard market settles only on NORMAL rounds. Sep40Only reads the SDEX mock
directly. Both ask whether tUSTRY exceeds USD 1.01. This fixed threshold
misses downward moves and NAV changes. If the Wasm supports NavDeviationAbove,
the Guard market instead asks about a deviation greater than 100 bps.

## Prices and limitations

- **tUSTRY** models a US Treasury fund. Two publicly writable SEP-40 mocks
  start at the same Horizon tUSTRY/tUSDC midpoint. Both must be fresh within
  900 seconds. One attester posts a 24-hour Horizon snapshot, valid for an
  hour. The minimum is two trades and USD 1 of volume. If activity has aged
  out, deployment repeats the two bootstrap trades and checks Horizon again.
  Both sides of the book must still have liquidity. The two mock NAV publishers
  each vote USD 1.00. Quorum is two and agreement tolerance is 10 bps. Expected
  daily accrual is 1 bp. Trading hours are weekdays 13:30–20:00 UTC.
- **CETES** uses the Etherfuse sandbox SAC and RedStone's USD feed. With no
  public testnet issuer NAV, one publisher posts a **mock** MXN NAV equal to
  RedStone USD per CETES divided by Reflector USD per MXN. Quorum is one and
  snapshots are disabled. The FX and price feeds have a four-day freshness
  window. Changes in quotes can cause NAV_DEVIATION. Check the reported reason
  bits for CAUTION. Assumed hours are weekdays 14:30–21:00 UTC.
- **XLM** trades continuously with no NAV or snapshot requirement. Reflector
  CEX prices expire after 900 seconds and roughly hourly RedStone prices after
  7,200 seconds. With `min_sources = 1`, a single fresh quote can yield NORMAL.
  The guard sets SOURCES_LOW only below the minimum. Zero fresh quotes halt.
- Each asset allows one hour of fallback history. Actual states depend on
  live data. Deployment seeds once. Refresh feeds and observations separately
  for later demos.

Status reads stored rounds, open challenge counts, pool balance, prediction
markets, perp vaults and option series status by RPC simulation without keys.
Perp open positions count distinct addresses in the deployment's `publicKeys`
only. The contract exposes positions by user and has no global counter.
Timestamps are 300-second bucket starts. USD values are decimal strings or null.

## Mock assets and Horizon snapshots

tUSTRY and tUSDC have no backing or redemption value. The issuer records mock
descriptions, enables revocation and clawback and disables required authorization.
The distributor receives 10,000 of each asset. The original NAV publisher,
attester, market maker, trader and agent receive 100 each. Bootstrap repairs
missing trustlines and replenishes zero balances. The market maker bids at
0.98 and 0.99 and asks at 1.01 and 1.02 for five tUSTRY per level. Two trader
swaps produce 2 tUSDC of volume. Successful transaction memos and a completion
marker allow bootstrap to resume without recreating the order book.

Snapshot reads public data from Horizon, including the Etherfuse CETES/XLM
pool. A prepared demo may show `unissued`. Both 24-hour window boundaries
are inclusive. Counts use trade records and distinct participating accounts,
excluding pool IDs. Pool statistics include only that pool's trades.
Volume and depth use seven-decimal counter units (XLM for CETES/XLM).
Depth includes up to 200 levels per side within 2% of the midpoint. A missing
side gives zero depth. Pools report reserves, fee and pre-fee spot price,
which is null without liquidity.

## Offline checks

```sh
npm --prefix scripts test
npm --prefix scripts run typecheck
```

Tests use fixtures and mocked network calls. Live Friendbot funding,
transaction submission and contract deployment require a testnet run.

## Attack replays

Replay the contract/oracle-integration and stolen-key failure classes against
the deployed testnet contracts:

```sh
npm --prefix scripts run attack -- --dry-run
npm --prefix scripts run attack -- <scenario>
```

The runner creates fresh paired prediction markets and calls with
`deploy --markets --expiry-mins 8`, drives the guard and both guarded and naive
consumers, invokes `npm --prefix agent run once` for the watcher challenge, and
writes `runs/<scenario>-<ts>.json`. Stop any separate `agent run loop` first.
Latest completed runs are linked from the repository README under "Attack
replays". `npm --prefix scripts test` covers scenario planning, record shape
and consumer-reaction decoding offline.
