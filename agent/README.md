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

The report reads the local journal and needs no credentials. The other two commands below **sign and submit testnet transactions**. Run one agent per state directory. A pass can take longer than a minute while waiting for confirmation and reveal ledgers. The loop targets 60 seconds between starts and never overlaps passes.

```sh
npm --prefix agent run once
npm --prefix agent run loop
```

Before running either command, bootstrap the demo accounts and deploy and initialize the contracts. The agent expects the following files relative to the repository root.

- `.keys/testnet.json` contains testnet secret keys named `agent`, `attester` and `marketMaker`. Fund the agent with testnet XLM and tUSDC and give it a tUSDC trustline.
- `deployments/testnet.json` contains the bootstrap network settings and the issuer and `sacId` for each of `assets.tUSTRY` and `assets.tUSDC`. The `contracts` object holds `guard`, `challenge`, `predictionMarket`, `sdexFeed` and `secondaryFeed`. The keeper reads the decimal IDs in `markets.guard` and `markets.naive`. It reads each market's expiry from the contract.
- Register the guard assets, feed sources, attester and challenge contract. Publish the initial issuer NAV and store a round. Only the configured publishers submit NAV votes. The agent never publishes NAV.

## Prediction markets

For each configured ID, `market(id)` returns the [contract's Market](../contracts/README.md#settlement) with `spec`, oracle `resolution`, Yes/No `pools` and `status`. Betting closes at `spec.close_ts`. The keeper starts settlement at `spec.expiry_ts` for `Open` and `Deferred(reason)` markets and stops at `Settled(side, price)` or `Void`.

The keeper calls `settle` at most once per market per resolution bucket (300 seconds for both demo markets). The contract applies the settlement window and cutoff. Retries continue after the window because the last eligible Guard round can turn Normal after the keeper's attempt in that bucket. The journal records the attempt bucket and, on success, the confirmation time to avoid another call if confirmation crosses a bucket boundary.

For a registered local Guard asset, the keeper reuses a confirmed refresh in the same bucket. Otherwise it waits for refresh confirmation before submitting the group's settlements. Refresh and settlement are separate transactions in different ledgers. A failed refresh skips that group for this pass. Sep40Only markets and markets without a locally refreshable asset settle independently. After the expiry bucket, the keeper tries the demo Sep40Only market before the reporter overwrites the feed's only retained sample.

For a past expiry bucket, the watcher records `round_at(asset, expiry_ts)` in the journal as `expiry_round` after the local group's settlement attempts. The record includes state, reason bits, decoded reason names, price and bucket timestamp. A halted round has state `Halt` and price zero. A missing or evicted round is null. The contract may use a later normal round within the window.

## What runs

The keeper first resumes pending reveals, expires missed commits, finalizes undisputed claims, clears overdue caution flags and calls `resolve_timeout` on overdue disputes. Each pass then processes new observations in this order.

1. **Reporter** reads the tUSTRY/tUSDC pair from Horizon. The adapter in `src/market.ts` copies and extends the aggregation in `scripts/src/market.ts` so one set of trades supplies the snapshot, VWAP and evidence. The market maker sets the publicly writable mock SEP-40 feeds. The SDEX feed uses the deliberately manipulable window VWAP, falling back to the two-sided midpoint. It skips a missing price. The second venue is a **mock issuer quote** using accepted USD NAV with a signed spread. The attester timestamps the snapshot at the earlier of the RPC and Horizon ledger closes. If the same attester has already posted a newer snapshot, the reporter waits for the next pass. The demo treats one tUSDC as one USD.
2. **Keeper** refreshes each registered asset once per 300-second ledger-time bucket regardless of market state. The guard also stores a round on each snapshot post. The keeper handles settlement as described above.
3. **Watcher** reads `status` and `evaluate` only for assets the keeper tried to refresh in this pass. It files `LiveStateMismatch` only if the live state is still stricter, for example after a failed refresh. This avoids spending a bond on stale feeds that the agent just updated. Other checks run every pass using the NAV, posted snapshot and market observations from before the reporter's writes.

The watcher records the accepted NAV and the lowest and highest agreeing votes. It compares the last two guard checkpoints at their ledger acceptance times, falling back to the journal's observations when checkpoints are unavailable. For a pending NAV the watcher looks up the close time of the ledger that wrote the pending entry. It checks the price against both the latest checkpoint and the last checkpoint at or before the 24-hour cutoff, using the earliest retained point if all checkpoints are newer. If the RPC cannot supply the ledger or checkpoints, the pass reports an incomplete check. Only the accepted NAV supplies the market reference. The allowed absolute move is the asset's prorated daily accrual plus jump tolerance. For each attester whose snapshot timestamp is covered by Horizon and RPC, the watcher recomputes 24-hour trades, volume and unique accounts at that timestamp. Evidence identifies the attester. Historical depth is compared only when the agent recorded a contemporaneous book. Horizon serves the current book.

The keeper withdraws the agent's claimable balance at the end of the pass.

The watcher checks the same SDEX price the reporter computed. It compares that price to the issuer NAV, falling back to the last trade before the window and then the latest two-sided midpoint recorded and confirmed before the window. With no reference it skips the price comparison.

- With no trades, the watcher can also use an earlier confirmed midpoint within the window if it has no older reference. A midpoint move strictly above the threshold triggers `ThinMarket` only when the side that moved has depth strictly below `AGENT_MIN_VOLUME_USD` within ±2% of the midpoint. The watcher selects the larger absolute change in best quote, using the price reference when earlier quotes are unavailable. Ties use the ask for a rise and the bid for a fall. Evidence includes both quotes, the selected side, its depth, the midpoint and the reference. The posted snapshot still sums both sides.
- With trades, a VWAP move strictly above the threshold triggers `ThinMarket` if volume is low or the number of distinct accounts is at or below the cutoff. `WashTrading` requires a self-cross or a cycle among those few accounts that moves the VWAP beyond the threshold. Buying at 1.01 and selling the same amount at 0.99 leaves the VWAP at 1.00.

The watcher submits these findings, `FalseSnapshot` and `NavMisreport` as optimistic evidence. The contract judges `LiveStateMismatch` directly. Public mock feeds make the demo unsuitable for real economic incentives.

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

The demo starts at a 10 tUSDC bond. Each pending or open claim on the same asset doubles the next bond. Closed claims also count until 3,600 seconds after their commit. The current contract counts refunded claims during that window. Once guard hardening is deployed, refunded claims will no longer count. The default cap covers two doublings (20 and 40 tUSDC). Above the cap the watcher logs `over_max` and skips the claim.

Rules alone decide whether to file. When enabled, Claude receives the finding including its public trade data. The explanation is capped at 80 words. Missing credentials and service failures use a template.

## Evidence, recovery and accounting

Each finding yields `agent/evidence/<hash>.json`. Hash the file's `evidence` member (asset, kind and detector evidence) with SHA-256 over compact UTF-8 JSON with recursively sorted object keys, array order preserved and bigint values written as decimal strings. The explanation sits outside the hash. The URI is `evidence:<hash>`. Prices and USD values use 14 decimals.

The watcher checks other open or disputed claims for the asset and kind, the required bond and the simulated transfer authorization. Before committing, it checks the local XDR layout against an RPC simulation of `commitment_of` using a throwaway salt and a dummy claim of the same kind. The actual commitment uses a fresh 32-byte salt and the real evidence hash locally. Reveal waits for the configured ledger delay. Challenge windows and the last ID come from instance storage. Guard configuration, NAVs and snapshots come from persistent ledger entries. These storage layouts must match the contracts in this revision.

Keep `agent/state/claims/` private. It holds reveal data and reserves each hash across restarts. Failed submissions with a definite rejection can retry. An uncertain submission stays reserved to avoid a duplicate. The keeper matches on-chain commitments to local data on the next pass. Keep the state directory with its deployment.

`agent/state/events.jsonl` records UTC time, role, action, asset, transaction hash (`tx`), result, kind, evidence hash, bond and reward. Inapplicable fields are null. The report counts successful commits and terminal outcomes. Net tUSDC includes actual pool awards and dispute shares, less rejected and expired bonds. Locked principal, returned principal, withdrawals and XLM fees do not change realized net tUSDC. Reward accounting requires the RPC to retain the settlement event. Both state and evidence directories are ignored by Git.
