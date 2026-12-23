# Testnet watcher

This Node.js agent monitors a Soroban guard and challenges suspect prices. It uses Stellar testnet only. tUSTRY and tUSDC are demo tokens.

## Install and run

Use Node.js 22.12 or newer and npm. From the repository root, install the locked dependencies and run the offline checks.

```sh
npm --prefix agent ci
npm --prefix agent test
npm --prefix agent run typecheck
npm --prefix agent run report
```

The report reads the local journal and needs no credentials. The other commands below **sign and submit testnet transactions**. Run one agent per state directory. A pass can take longer than a minute while waiting for confirmation and reveal ledgers. The loop targets 60 seconds between starts and never overlaps passes.

```sh
npm --prefix agent run once
npm --prefix agent run loop
```

Before running either command, bootstrap the demo accounts and deploy and initialize the contracts. The agent expects the following files relative to the repository root.

- `.keys/testnet.json` contains testnet secret keys named `agent`, `attester` and `marketMaker`. Fund the agent with testnet XLM and tUSDC and give it a tUSDC trustline.
- `deployments/testnet.json` contains the bootstrap network settings and the issuer and `sacId` for each of `assets.tUSTRY` and `assets.tUSDC`. The `contracts` object holds `guard`, `challenge`, `predictionMarket`, `sdexFeed` and `secondaryFeed`. The keeper reads the decimal IDs in `markets.guard` and `markets.naive`. It reads each market's expiry from the contract.
- Register the guard assets, feed sources, attester and challenge contract. Publish the initial issuer NAV and store a round. Only the configured publishers submit NAV votes. The watcher never publishes NAV. The separate [demo operator](#demo-operator) does.

## Prediction markets

For each configured ID, `market(id)` returns the [contract's Market](../contracts/README.md#settlement) with `spec`, oracle `resolution`, Yes/No `pools` and `status`. Betting closes at `spec.close_ts`. The keeper starts settlement at `spec.expiry_ts` for `Open` and `Deferred(reason)` markets and stops at `Settled(side, price)` or `Void`.

The keeper calls `settle` at most once per market per resolution bucket (300 seconds for both demo markets). The contract applies the settlement window and cutoff. Retries continue after the window because the last eligible Guard round can turn Normal after the keeper's attempt in that bucket. The journal records the attempt bucket and, on success, the confirmation time to avoid another call if confirmation crosses a bucket boundary.

For a registered local Guard asset, the keeper reuses a confirmed refresh in the same bucket. Otherwise it waits for refresh confirmation before submitting the group's settlements. Refresh and settlement are separate transactions in different ledgers. A failed refresh skips that group for this pass. Sep40Only markets and markets without a locally refreshable asset settle independently. After the expiry bucket, the keeper tries the demo Sep40Only market before the reporter overwrites the feed's only retained sample.

For a past expiry bucket, the watcher records `round_at(asset, expiry_ts)` in the journal as `expiry_round` after the local group's settlement attempts. The record includes state, reason bits, decoded reason names, price and bucket timestamp. A halted round has state `Halt` and price zero. A missing or evicted round is null. The contract may use a later normal round within the window.

## Demo operator

The watcher alone cannot keep tUSTRY `Normal`. The guard needs at least two trades in 24 hours and a NAV younger than its age limit. The demo operator (`src/operator.ts`) supplies both with **this project's own demo accounts**. These are the two NAV publishers, the market maker and the trader in `deployments/testnet.json`. Its trades are the project trading with itself on testnet, not organic volume.

```sh
npm --prefix agent run demo:once
npm --prefix agent run demo:loop -- --minutes 60
```

Both commands run the operator before each watcher pass. Without `--minutes` the loop does not end. They also need `trader`, `navPublisher` and `navPublisher2` in `.keys/testnet.json`. `once` and `loop` run the watcher without the operator and never load those three keys. Operator actions appear in the journal with role `operator`. A failed step is logged as `error` and neither stops the other steps nor the watcher.

Each pass does at most the following.

- **XLM.** Asks friendbot to top up any of the six accounts it holds that has less than 1,000 testnet XLM.
- **Trades.** When fewer trades than the guard's minimum (or less volume) would remain three hours from now, sends one transaction signed by both accounts. It restores the maker's four quotes (5 tUSTRY each at 0.98, 0.99, 1.01 and 1.02), buys 1 tUSTRY at 1.01 and sells 1 at 0.99. The average price is 1.00. It sends nothing more for 10 minutes after a confirmed or uncertain batch.
- **tUSTRY NAV.** At three quarters of the age limit (3 of 4 days) both publishers vote for this project's own schedule in `src/schedule.ts`, never for the NAV the guard has accepted. Otherwise a stolen key could move the NAV a little further with each vote. The schedule has an anchor value, date and growth. It is 1.00 without growth, like the demo quotes and the votes in `scripts/`. If the accepted NAV differs from it by more than the guard's agreement band of 10 bps, the operator logs `compare_nav` with result `disagrees`, at most once an hour, and keeps voting the schedule.
- **CETES NAV.** Once an hour reads the MXN cost that Etherfuse, the issuer of CETES, publishes at `api.etherfuse.com`. If it differs from the accepted mock NAV by at least 5 bps, publishes it. A price more than 3% (the guard's own halt threshold) from both the accepted NAV and the guard's market median is ignored and logged as `read_issuer_nav` with result `implausible`. If the Etherfuse price is unavailable or ignored when the age limit nears, publishes the configured accrual instead.

A CETES NAV is first limited to what the guard accepts, 20 bps plus 1 bp per day from both its latest checkpoint and the one 24 hours earlier. A larger correction therefore takes several days.

The CETES mock NAV was set once on 2026-12-19 to 1.18991 MXN, by dividing a RedStone price by a Reflector FX rate from a different time on a Saturday. Etherfuse published 1.198126 MXN on 2026-12-22, about 69 bps higher. When RedStone next updated, `evaluate` returned `Caution` with `NAV_DEVIATION`. The operator closes this gap in steps and the guard's limits are unchanged.

## Challenge a live mismatch

```sh
npm --prefix agent run challenge-live -- tUSTRY
```

This compares the stored round of tUSTRY, CETES or XLM with a simulated `evaluate`. Only if the live state is stricter does it lock a bond, commit and reveal a `LiveStateMismatch`. Otherwise it exits 1 without a transaction. The challenge contract evaluates the guard itself, settles inside the reveal transaction and refreshes the round, with no dispute window and no arbiter. The command writes `runs/live-mismatch-<ts>.json`. If an earlier run stopped between its commit and its reveal, the command names that claim and exits 1 instead of locking a second bond. `npm --prefix agent run once` then reveals it.

In [the run of 2026-12-22](../runs/live-mismatch-1797900500938.json) the stored state was `Normal` and the live state was `Halt` (`NO_SOURCES`, `SNAPSHOT_STALE`) because nobody had refreshed the feeds for two days. Our agent account [committed](https://stellar.expert/explorer/testnet/tx/8d75862bbfa146611e16cc1a817fd36f6130cac1669046c6609a7c3aff27a527) a 10 tUSDC bond. The [reveal](https://stellar.expert/explorer/testnet/tx/09c93e4d5890723b681e9886a18a36f8b6e44097fe2703c4546d5bc3fbfb166d) was accepted and credited the bond plus a 5 tUSDC reward from the pool that this project funded.

## Scheduled keeper

`.github/workflows/keeper.yml` runs `demo:loop` for 320 minutes. Its last job then starts the next run. Only one keeper works at a time. The hourly schedule is a watchdog: it starts a keeper if none is there, for example after a run that failed or ended within an hour. GitHub can delay or drop scheduled runs, so after such a fault a gap of hours is possible.

- **Stop:** cancel the run. Neither its last job nor the schedule starts another one. If a second run is waiting, cancel that one too. Disabling the workflow does not end a run that is under way, but nothing follows it.
- **Start again:** enable the workflow if it is disabled, then run "Testnet keeper" by hand (`gh workflow run keeper.yml`).
- **After 60 days without activity** in a public repository [GitHub disables scheduled workflows](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows). The keeper then stops after the run under way. Enable the workflow and start it by hand.

It reads the keys from the repository secret `STELLAR_TESTNET_ROLE_KEYS`. Without the secret it prints a notice and exits 0. The secret holds only the six roles the operator loads, not the issuer, admin or guardian. Leave it unset in a private copy: the keeper runs almost all day and would use up the account's GitHub Actions minutes. It can be set without printing it.

```sh
jq -c '{agent, attester, marketMaker, trader, navPublisher, navPublisher2}' .keys/testnet.json |
  gh secret set STELLAR_TESTNET_ROLE_KEYS
```

The journal, claim salts and evidence move between runs in the Actions cache, saved at the end of a run even if it failed. If GitHub kills the runner itself between a commit and its reveal, that salt is lost and the bond expires to the pool. Do not run a local agent or a replay with the same keys while the keeper runs.

## What runs

The keeper first resumes pending reveals, expires missed commits, finalizes undisputed claims, clears overdue caution flags and calls `resolve_timeout` on overdue disputes. Each pass then processes new observations in this order.

1. **Reporter** reads the tUSTRY/tUSDC pair from Horizon. The adapter in `src/market.ts` copies and extends the aggregation in `scripts/src/market.ts` so one set of trades supplies the snapshot, VWAP and evidence. The market maker sets the publicly writable mock SEP-40 feeds. The SDEX feed uses the deliberately manipulable window VWAP, falling back to the two-sided midpoint. It skips a missing price. The second venue is a **mock issuer quote** using the project's own NAV schedule with a signed spread. The attester timestamps the snapshot at the earlier of the RPC and Horizon ledger closes. If the same attester has already posted a newer snapshot, the reporter waits for the next pass. The demo treats one tUSDC as one USD.
2. **Keeper** refreshes each registered asset once per 300-second ledger-time bucket regardless of market state. The guard also stores a round on each snapshot post. The keeper handles settlement as described above.
3. **Watcher** reads `status` and `evaluate` only for assets the keeper tried to refresh in this pass. It files `LiveStateMismatch` only if the live state is still stricter, for example after a failed refresh. This avoids spending a bond on stale feeds that the agent just updated. Other checks run every pass using the NAV, posted snapshot and market observations from before the reporter's writes.

The watcher records the accepted NAV and the lowest and highest agreeing votes. It compares the last two guard checkpoints at their ledger acceptance times, falling back to the journal's observations when checkpoints are unavailable. For a pending NAV the watcher looks up the close time of the ledger that wrote the pending entry. It checks the price against both the latest checkpoint and the last checkpoint at or before the 24-hour cutoff, using the earliest retained point if all checkpoints are newer. If the RPC cannot supply the ledger or checkpoints, the pass reports an incomplete check. Only the accepted NAV supplies the market reference. The allowed absolute move is the asset's prorated daily accrual plus jump tolerance. For each attester whose snapshot timestamp is covered by Horizon and RPC, the watcher recomputes 24-hour trades, volume and unique accounts at that timestamp. Evidence identifies the attester. Historical depth is compared only when the agent recorded a contemporaneous book. Horizon serves the current book.

The keeper withdraws the agent's claimable balance at the end of the pass.

The watcher checks the same SDEX price the reporter computed. It compares that price to the issuer NAV, falling back to the last trade before the window and then the latest two-sided midpoint recorded and confirmed before the window. With no reference it skips the price comparison.

- With no trades, the watcher can also use an earlier confirmed midpoint within the window if it has no older reference. A midpoint move strictly above the threshold triggers `ThinMarket` only when the side that moved has depth strictly below `AGENT_MIN_VOLUME_USD` within ±2% of the midpoint. The watcher selects the larger absolute change in best quote, using the price reference when earlier quotes are unavailable. Ties use the ask for a rise and the bid for a fall. Evidence includes both quotes, the selected side, its depth, the midpoint and the reference. The posted snapshot still sums both sides.
- With trades, a VWAP move strictly above the threshold triggers `ThinMarket` if volume is low or the number of distinct accounts is at or below the cutoff. `WashTrading` requires a self-cross or a cycle among those few accounts that moves the VWAP beyond the threshold. Buying at 1.01 and selling the same amount at 0.99 leaves the VWAP at 1.00.

The watcher submits these findings, `FalseSnapshot` and `NavMisreport` as optimistic evidence. The contract judges `LiveStateMismatch` directly. Public mock feeds make the demo unsuitable for real economic incentives.

## USTRY mirror

When `deployments/testnet.json` has `mirror.market` and `mirror.publishedValue`, each loop pass also copies two mainnet prices of USTRY to these testnet feeds. `src/mirror.ts` reads them from [Reflector DEX and the published-value contract](../shared/ustry.ts) by simulation only. It asks two public servers at once, waits up to 5 seconds for both and takes the reading with the newest timestamp that is not in the future. The feeds answer SEP-40 `lastprice(Other("USTRY"))` with 14 decimals and the timestamp of the source.

The feeds are two instances of this project's own [mirror contract](../contracts/README.md#ustry-mirror). Its only writer is the account given at deployment, which must be the market maker. The mirror writes when the price differs by at least 1 bp or the source's timestamp has advanced by at least 300 seconds. It refuses a price that is not positive (`not_positive`), later than the testnet ledger (`future`), older than one hour (`stale`) or older than the stored one (`older`) and logs that word as the result. The feed then keeps its last timestamp and ages.

## Desk prices and collateral price clock

When `deployments/testnet.json` has `desk` (a contract ID), the loop calls `sync()` on it whenever the prices in the two mirror contracts differ from those of the last confirmed `sync()`. The desk then copies them into its own feeds.

When `deployments/testnet.json` has `collateralPrice.contract` and `collateralPrice.asset` (a token contract), the loop also calls `observe(Stellar(asset))` on that contract, after the mirror and the desk. It does so on the first pass at least 300 seconds after the last confirmed call and signs with the agent account, as for `sync`. Neither call asks for authorisation. A failed call is logged and tried again on the next pass.

## Settings

The process reads optional environment variables directly. Tune the 250 bps move threshold to the maker spread and keep quotes centered on NAV as it changes. Tune the volume and account cutoffs for the market. At the defaults, a cycle involving three accounts and at least $1,000 of volume can escape both trade rules if there is no self-cross.

| Variable | Default | Meaning |
| --- | ---: | --- |
| AGENT_WINDOW_SECS | 300 | Trade window for VWAP and movement |
| AGENT_MOVE_BPS | 250 | Strict VWAP or midpoint deviation from the reference |
| AGENT_MIN_VOLUME_USD | 1000 | Minimum trade volume or quote-only book depth in whole USD |
| AGENT_MAX_ACCOUNTS | 2 | Inclusive distinct-account cutoff for thin trades and wash cycles |
| AGENT_SNAPSHOT_BPS | 50 | Per-field tolerance relative to the independent snapshot |
| AGENT_SPREAD_BPS | 5 | Signed mock quote offset, greater than −10000 |
| AGENT_MAX_BOND | 400000000 | Maximum per claim in 10⁻⁷ tUSDC units (40 tUSDC) |
| ANTHROPIC_API_KEY | unset | Enable an optional Claude Messages explanation of the finding |
| AGENT_LLM_MODEL | claude-haiku-5-5 | Messages model |

The demo starts at a 10 tUSDC bond. Each pending or open claim on the same asset doubles the next bond. Accepted, rejected and expired claims also count until 3,600 seconds after their commit. Refunded claims do not. The default cap covers two doublings (20 and 40 tUSDC). Above the cap the watcher logs `over_max` and skips the claim.

Rules alone decide whether to file. When enabled, Claude receives the finding including its public trade data. The explanation is capped at 80 words. Missing credentials and service failures use a template.

## Evidence, recovery and accounting

Each finding yields `agent/evidence/<hash>.json`. Hash the file's `evidence` member (asset, kind and detector evidence) with SHA-256 over compact UTF-8 JSON with recursively sorted object keys, array order preserved and bigint values written as decimal strings. The explanation sits outside the hash. The URI is `evidence:<hash>`. Prices and USD values use 14 decimals.

The watcher checks other open or disputed claims for the asset and kind, the required bond and the simulated transfer authorization. Before committing, it checks the local XDR layout against an RPC simulation of `commitment_of` using a throwaway salt and a dummy claim of the same kind. The actual commitment uses a fresh 32-byte salt and the real evidence hash locally. Reveal waits for the configured ledger delay. Challenge windows and the last ID come from instance storage. Guard configuration, NAVs and snapshots come from persistent ledger entries. These storage layouts must match the contracts in this revision.

Keep `agent/state/claims/` private. It holds reveal data and reserves each hash across restarts. Failed submissions with a definite rejection can retry. An uncertain submission stays reserved to avoid a duplicate. The keeper matches on-chain commitments to local data on the next pass. Keep the state directory with its deployment.

`agent/state/events.jsonl` records UTC time, role, action, asset, transaction hash (`tx`), result, kind, evidence hash, bond and reward. Inapplicable fields are null. The report counts successful commits and terminal outcomes. Net tUSDC includes actual pool awards and dispute shares, less rejected and expired bonds. Locked principal, returned principal, withdrawals and XLM fees do not change realized net tUSDC. Reward accounting requires the RPC to retain the settlement event. Claims that settled before this state directory existed are not counted. Both state and evidence directories are ignored by Git.
