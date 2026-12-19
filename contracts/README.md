# RWA oracle guard

Testnet prototype for Soroban. Each asset has a USD reference price, a state
and a bit mask explaining the state. A protocol can use the SEP-40 reads alone
or inspect the full report before accepting a price.

## Build and run

From the repository root, with Rust installed through rustup, run

```sh
cargo test --manifest-path contracts/Cargo.toml
cargo build --manifest-path contracts/Cargo.toml --release --target wasm32v1-none -p guard
cargo build --manifest-path contracts/Cargo.toml --release --target wasm32v1-none -p challenge
```

The toolchain file selects stable Rust and the Wasm target. The tests run in
the local Soroban host without a network or signer. The Cargo Wasm command
checks compilation only. SDK 30 requires CLI version metadata even for that
step, so the root Cargo config supplies a default of 30.1.0.

For usable Wasm files, run Stellar CLI 30.1.0 from the repository root.
This step finalizes the exported contract spec (spec shaking). Use the files
in the separate output directory to avoid picking up raw Cargo artifacts.

```sh
stellar contract build --manifest-path contracts/Cargo.toml --locked --out-dir contracts/target/stellar
stellar contract info interface --wasm contracts/target/stellar/guard.wasm --output rust
```

## Interface

`Asset` is `Stellar(Address)` or `Other(Symbol)`. All prices, NAVs and USD
amounts are positive or zero as applicable, encoded as `i128` in units of
10⁻¹⁴. Timestamps are Unix seconds (`u64`) unless marked otherwise.
`PriceData` contains `price` and `timestamp`.

Supply the admin address at deployment (`-- --admin <address>` in Stellar CLI).
The constructor requires that admin's authorization. Configure the asset,
publish NAV and post a snapshot. Each successful `publish_nav`, `post_snapshot`,
`issuer_flag`, `admin_halt` and `set_challenge_flag` stores a round in the same
transaction, so `status` and `lastprice` reflect the change immediately.
Call `refresh` after configuration or external feed and SAC changes, and as
time passes. Check the returned timestamp for freshness.

| Call | Authority | Result or effect |
| --- | --- | --- |
| `__constructor(admin: Address)` | supplied admin | Set the admin atomically at deployment |
| `set_asset(asset, config)` | admin | Register or replace an AssetConfig and its roles |
| `publish_nav(asset, nav, ts)` | NAV publisher | Positive NAV in quote currency, strictly increasing ts |
| `post_snapshot(asset, snapshot)` | attester | Replace liquidity data, nondecreasing ts |
| `issuer_flag(asset, flag)` | issuer | Set None, Frozen or RedemptionsPaused |
| `admin_halt(asset, active)` | admin | Set or clear the halt |
| `set_challenge_flag(asset, active)` | registered challenge contract | Set or clear a challenge |
| `evaluate(asset)` | public | Live GuardReport, no storage writes |
| `refresh(asset)` | public | Evaluate, store and return GuardReport |
| `status(asset)` | public | Last stored GuardReport, NoRound before the first stored round |
| `round_at(asset, timestamp)` | public | Option&lt;GuardRound&gt; for the 300-second bucket, including HALT, None for a missing or evicted bucket |
| `base()`, `assets()` | public | Other(USD), Vec&lt;Asset&gt; in registration order |
| `decimals()`, `resolution()` | public | 14 and 300 (u32) |
| `last_timestamp()` | public | Latest stored bucket across all assets, initially 0 |
| `lastprice(asset)` | public | Option&lt;PriceData&gt;, **None on HALT** or before the first stored round |
| `price(asset, timestamp)` | public | Option&lt;PriceData&gt; for the timestamp rounded down to the 300-second bucket start, None for missing or halted rounds |
| `prices(asset, records: u32)` | public | Option&lt;Vec&lt;PriceData&gt;&gt; from the last records slots, newest first, omitting halted slots, None if empty |

The history holds 64 distinct buckets per asset. Storing another round in the
same bucket replaces the entire slot. A `GuardRound` stores `price` (zero for
HALT), `state`, `reasons` and `timestamp` rounded down to the bucket start.
SEP-40 reads still include CAUTION prices and omit HALT. The last NORMAL,
last open-market NORMAL and last usable prices survive replacements and eviction.

Writes and refreshes extend the instance and code TTL and the TTL of persistent
entries they use from a threshold of 518,400 ledgers to 1,036,800 ledgers
(about 30 and 60 days at five seconds per ledger). Storing a round covers
the asset list and that asset's config, NAV observations, snapshot, flags,
reference prices, latest report and history. Refresh each asset separately.

`GuardReport` contains `state` (Normal, Caution, Halt), `reasons: u32`,
`price: i128`, `nav_usd` and `median` (both Option&lt;i128&gt;),
`sources_fresh` and `sources_total` (both u32, excluding FX), and `timestamp`.

* NORMAL uses the median. For even counts the midpoint rounds down.
* CAUTION clamps the median to the NAV band. The allowed displacement rounds
  down to whole price units. A stale published NAV still participates in the
  comparison and clamp when convertible. If NAV is missing or FX conversion
  fails, CAUTION serves the last stored NORMAL price with `FALLBACK_PRICE`.
  The timestamp marks the current bucket, so the fallback price can be older.
  Without a prior NORMAL price the guard enters HALT in this case.
* HALT takes precedence. Only the report carries the last NORMAL or CAUTION
  price for diagnostics, or zero if there has never been one.

## AssetConfig

| Field | Meaning |
| --- | --- |
| `sources`, `fx` | Vec&lt;Feed&gt; for USD per token and USD per quote unit respectively. Use an empty FX list for USD. |
| `token`, `watch_holders` | Optional SAC address and Vec&lt;Address&gt;. A nonempty watch list requires a token. |
| `nav` | NavConfig with publisher, max_age_secs, quote (Usd or Fx), expected_daily_accrual_bps and jump_tolerance_bps. Changing quote clears both NAV observations. |
| `thresholds` | min_sources, max_dispersion_bps, nav_dev_caution_bps, nav_dev_halt_bps, snapshot_max_age_secs, min_volume_24h_usd, min_trades_24h and closed_move_bps. Halt threshold must be at least the caution threshold. |
| `schedule` | always_open bypasses the UTC schedule. weekday_mask selects opening days from Monday bit 0 to Sunday bit 6. Sessions include open_minute (0–1439) and exclude close_minute (0–1440). A lower close minute ends the session on the next UTC day. Equal endpoints are invalid. |
| `attester`, `issuer`, `challenge_contract` | Two addresses and an optional address. Challenge writes fail when unregistered. |

Each Feed has `max_age_secs: u64` and a `source`. All source and FX contract
addresses and the optional token must be contract addresses (`C…`).
`set_asset` rejects account addresses in these fields with `InvalidConfig`.
Configure independent feeds as each entry counts once. A sample is fresh
through its age limit.
Failed calls, missing values, future timestamps, nonpositive prices and
unrepresentable conversions are excluded. Scaling down truncates.

| Source | Read |
| --- | --- |
| Sep40 { contract, asset } | lastprice(asset) and decimals() |
| RedStone { contract, feed_id: String } | read_price_data_for_feed(feed_id), U256 at 8 decimals, write_timestamp in ms divided by 1000 |
| Chainlink { contract, data_id: BytesN&lt;32&gt;, decimals: u32 } | latest_round(data_id, decimals), I256 answer, u64 round_id and timestamp |

`MarketSnapshot` carries `volume_24h_usd`, `trades_24h`,
`unique_traders_24h`, `depth_usd` and `ts`. Counts and basis points are u32.
Only volume and trades gate liquidity. NAV and snapshot writes reject future
timestamps. FX conversion multiplies NAV by the fresh FX median and rounds down.

## Reason bits

Combine flags with bitwise OR. Limits in basis points use strict greater-than
comparisons (10,000 bps = 100%). The constants are exported by the guard crate.

| Mask | Constant | Trigger |
| --- | --- | --- |
| 0x0001 | SOURCES_LOW | Positive fresh count below min_sources |
| 0x0002 | NO_SOURCES | Zero fresh prices, HALT |
| 0x0004 | DISPERSION | A fresh price too far from the median |
| 0x0008 | NAV_STALE | NAV missing or too old |
| 0x0010 | FX_STALE | No usable FX conversion for Fx |
| 0x0020 | NAV_DEVIATION | Absolute median deviation relative to USD NAV exceeds caution, HALT above halt threshold |
| 0x0040 | NAV_JUMP | Absolute change relative to previous quoted NAV exceeds daily accrual prorated by elapsed seconds plus tolerance |
| 0x0080 | CLOSED_MARKET_MOVE | Closed and median moved too far from the last NORMAL price stored while open, if any |
| 0x0100 | SNAPSHOT_STALE | Snapshot missing or too old |
| 0x0200 | THIN_MARKET | Volume or trades below minimum |
| 0x0400 | ISSUER_FREEZE | Frozen flag or watched SAC authorization not confirmed, HALT |
| 0x0800 | REDEMPTIONS_PAUSED | Issuer paused redemptions, HALT |
| 0x1000 | CHALLENGED | Active challenge |
| 0x2000 | ADMIN_HALT | Admin halt active, HALT |
| 0x4000 | FALLBACK_PRICE | CAUTION serves the last NORMAL price without a NAV band, or HALT reports a previous usable price |

Events use the name as the first topic and the asset as the second, except
`initialized` which has no asset. The other names are `asset_configured`,
`nav_published`, `snapshot_posted`, `issuer_changed`, `challenge_changed`,
`admin_halt` and `state_changed`. The latter emits on the first stored round and
state transitions with state, reasons and bucket timestamp.

## Bonded challenges

Deploy `challenge` with an authorized `admin`. That admin calls `init(config)`
once. Supply the `guard` and SEP-41 `bond_token` addresses (tUSDC SAC for
the demo), the `arbiter`, and the amounts and windows below. Register this
contract as the asset's `challenge_contract` in the guard and store an initial
round. A commit requires a stored round and reads the live state before
taking the bond. Keep registration in place so flag changes can succeed.
Amounts use the bond token's smallest unit. Anyone can authorize
`fund(from, amount)` from their own balance. `pool()` excludes locked bonds
and credits awaiting withdrawal.

```text
commit(challenger, asset, commitment) -> id, lock required_bond(asset)
  |-- missed reveal deadline -> expire(id) -> bond to pool
  `-- reveal(id, claim, salt)
        |-- LiveStateMismatch -> refresh and credit, refund, or slash
        `-- Evidence -> try to raise CHALLENGED -> CAUTION (HALT takes precedence)
              |-- no dispute by deadline -> finalize(id) -> credit challenger
              `-- dispute(id, disputer) -> lock equal bond
                    |-- arbiter resolve(id, challenger_wins) -> credit winner
                    `-- resolve_timeout(id) -> refund both bonds
```

Compute `commitment_of(asset, claim, salt, challenger)` locally or simulate
privately. Keep the claim and a fresh unpredictable salt private until reveal.
The digest is `SHA-256(XDR(asset) || XDR(claim) || salt || XDR(challenger))`.
Each XDR is a separate Soroban ScVal encoding. Concatenate those bytes with
the **raw 32 bytes** of salt in the indicated order, with no enclosing tuple
or extra delimiters. `commit` and `reveal` require the challenger's authorization.
Wait at least `reveal_min_ledgers` (minimum 1) after commit. Reveal through
`committed_at + reveal_max_secs`, inclusive. Anyone may expire it later.
Initialization requires `reveal_max_secs >= 10 * reveal_min_ledgers` to
allow twice the nominal five seconds per ledger. The dispute and resolution
windows must both be positive.

| Claim | Decision |
| --- | --- |
| `LiveStateMismatch` | Compare live `evaluate` with stored `status` (HALT > CAUTION > NORMAL) at commit and reveal. Settle at reveal using the rules below. |
| `Evidence({kind, evidence_hash, uri})` | Supply a Symbol from ThinMarket, FalseSnapshot, WashTrading, NavMisreport or KeyCompromise, a 32-byte hash and a String URI. The contract records the evidence without fetching it. Only a dispute requires the arbiter. |

For `LiveStateMismatch`, the commit records the stored state and round
timestamp plus the live state. Apply the first matching rule at reveal.

1. If live is stricter than the current stored state, accept and `refresh`.
   The corrected round is the stored timestamp immediately before refresh.
2. Otherwise, refund the bond without reward if the stored state tightened
   since commit or live was stricter than stored at commit. This covers a
   third-party refresh within the same timestamp bucket and price recovery.
3. Otherwise reject and move the entire bond to the pool.

`SourceDisagreement` is a follow-up. Public guard reports omit the configured
source list and dispersion limit needed to check a particular source.

Anyone authorizing an equal bond can dispute before
`revealed_at + dispute_window_secs`. At or after that instant anyone can
finalize an undisputed claim. Only the arbiter can resolve a dispute before
`revealed_at + dispute_window_secs + resolve_timeout_secs`. From that instant
anyone can close it with `resolve_timeout(id)`, refunding both bonds without
reward or slash.

`get(id)` returns the record. `open_count(asset)`
counts unresolved Evidence claims, including disputed ones. The last active
flagged challenge tries to clear the guard flag on settlement. Starting at
`revealed_at + max_caution_secs`, anyone can call `expire_caution(id)` to
remove that claim's flag contribution without settling it or releasing funds.
Other flagged claims keep their protection. Deadlines require a caller.
A failed guard flag update emits `flag_failed` with the asset and requested
boolean. Reveal and settlement continue. A failed clear can leave the guard
flag set until the registered contract clears it.

### Incentives and accounting

* `required_bond(asset)` starts at `base_bond`. For each unsettled commit
  or claim, and each settled one committed less than `escalation_window_secs`
  ago, add `ceil(current * escalation_bps / 10000)` once. At 10,000 bps,
  three successive bonds are 1×, 2× and 4×. Call `expire` to close abandoned
  commits. A disputer matches the original bond even after escalation.
* The winner recovers their bond. In a dispute they also get half the
  loser's bond rounded down, with the rest going to the pool. Only a winning
  challenger gets `reward`, paid at settlement from the pre-slash pool.
  Only the first acceptance per `(asset, evidence_hash)` or
  `(asset, corrected round timestamp)` earns a pool reward. Later wins
  recover the bond without another reward. A short pool pays its available
  balance and emits `pool_short`, even if empty. No top-up is owed later.
* Settlement and refunds credit `claimable(to)`. The recipient authorizes
  `withdraw(to)` to transfer the entire credit to that same address. If a
  trustline cannot receive, the credit remains available for retry.
* Set the bond above the value of forcing a false CAUTION. Allow for the
  likelihood of detection and for colluding parties recovering half the
  slash. Optimistic claims need active monitors or false evidence can win
  by default. Keep the reward below the cost of moving the live price
  yourself, or a challenger could manufacture a mismatch for profit.
* Demo mock feeds are publicly settable. Anyone can manufacture mismatches
  and drain rewards, so keep the testnet pool small. Challenges on mock-fed
  assets demonstrate the workflow and make no economic claim.

Event topics start with the name and id. Names are `commit` (also indexed
by asset), `reveal`, `dispute`, `resolve`, `finalize`, `slash`, `expire`,
`caution_expired`, `flag_failed`, `refund` and `pool_short`. Accepted and rejected
claims emit `finalize`. Refunded claims emit `refund`.

## What is mocked

`mocks.wasm` implements all three feed read interfaces in one demo contract.
Anyone can set prices with `set_sep` (shared decimals per instance), `set_red`
and `set_chain`. Tests use synthetic NAV, liquidity, roles, ledger time and
evidence. Challenge tests register both contracts and use the SDK host's
Stellar Asset Contract for transfers. The freeze test exercises SAC
authorization. No live market data or off-chain attestation service is included.

## Binary prediction markets

One `prediction_market` instance holds multiple markets. From the repository
root, compile the market and run the attack demo in the local Soroban host.

```sh
cargo build --manifest-path contracts/Cargo.toml --release --target wasm32v1-none -p prediction_market
cargo test --manifest-path contracts/Cargo.toml -p prediction_market naive_market_pays_manipulator_guarded_market_defers
```

The demo uses a real guard and host Stellar Asset Contract (SAC) with synthetic
balances and ledger time. The mock SEP-40 feed keeps only the latest sample.
Its `price` returns that sample for the matching 300-second bucket. Raising
the sample by 2% pays the YES bettor on the raw feed while the guard reports
CAUTION and the guarded market retains both stakes.

| Call | Authority | Result or effect |
| --- | --- | --- |
| `__constructor(admin)` | admin | Set the deployment admin |
| `create_market(creator, spec)` | creator | Return a new u64 market ID |
| `market(id)` | public | Spec, oracle resolution at creation, pools and status (Open, Deferred, Settled or Void) |
| `bet(user, id, side, amount)` | user | Transfer a positive SEP-41 amount into escrow before close |
| `pools(id)` | public | Total Yes and No stakes |
| `position(id, user)` | public | User's stakes and claimed flag |
| `settle(id)` | public | Return the resulting status, including the deferral reason or settled side and price |
| `claim(user, id)` | user | Transfer and return the payout or refund once |

`MarketSpec` contains `question`, `asset` (SEP-40), `oracle`, `oracle_kind`
(Sep40Only or Guard), `condition`, `collateral` (e.g. tUSDC SAC),
`close_ts`, `expiry_ts`, `settle_window_secs` and `max_defer_secs`. Use contract
addresses for the oracle, collateral and Stellar asset. The oracle must return a
positive resolution. Betting must close strictly after creation and strictly
before `expiry_ts` rounded down to that resolution. The settlement window cannot
exceed 32 resolutions or the maximum deferral, which is capped at seven days.
Guard markets also require `settle_window_secs >= resolution` and
`max_defer_secs < 63 × resolution` to stay within the guard's 64-bucket history.

PriceAbove and PriceBelow compare prices strictly in oracle units.
NavDeviationAbove is deferred for follow-up because the deviation can itself
trigger CAUTION. Events are `created`, `bet`, `deferred`, `settled`, `voided` and
`claimed`, each indexed by market ID. Writes extend the instance and the
market (including pools) and position entries they use at the guard's TTL
threshold and target. This includes the market read during a claim.

### Settlement

1. Anyone can call `settle` from `expiry_ts`. For Guard, refresh and settle in the same transaction when possible.
2. Guard markets void without querying the oracle at or after the earlier of `expiry_ts + max_defer_secs` and `expiry_bucket_start + 63 × resolution`. The expiry bucket starts at `expiry_ts` rounded down to the resolution.
3. Before that cutoff, `settle` checks `round_at` from the expiry bucket forward, one bucket per whole resolution in `settle_window_secs`. The first bucket whose latest round is NORMAL determines the outcome. A later refresh in the same bucket replaces the earlier round, so a NORMAL round replaced by CAUTION cannot settle. Missing, challenged and HALT rounds also cannot settle. With no match, the market defers with a reason.
4. Sep40Only asks for `price(asset, expiry_ts)`. On None it accepts `lastprice` only within one resolution either side of expiry. It voids after the deferral deadline.
5. Winners receive both pools pro rata, rounded down without fees. Dust stays in escrow. Void or an empty winning pool refunds each user's full stake.
