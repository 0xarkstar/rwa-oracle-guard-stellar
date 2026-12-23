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

The network rejects contract code above 131,072 bytes. The release profile
strips symbols, and `sh contracts/check-wasm-size.sh` builds every workspace
contract and checks each Cargo Wasm size against that limit.

## Interface

`Asset` is `Stellar(Address)` or `Other(Symbol)`. All prices, NAVs and USD
amounts are positive or zero as applicable, encoded as `i128` in units of
10⁻¹⁴. Timestamps are Unix seconds (`u64`) unless marked otherwise.
`PriceData` contains `price` and `timestamp`.

### Deployment order

1. Deploy with the single `__constructor(admin, guardian, delay)`. The admin
   authorizes deployment. Use separate addresses and a positive delay in
   seconds, e.g. `-- --admin <admin> --guardian <guardian> --delay 600`.
2. During setup call `set_asset(asset, config)` for each asset, including the
   issuer, applicable NAV publishers and attesters, and optional challenge contract. Check
   roles and feeds before opening the guard to consumers.
3. Call `finalize_setup()` as admin. This permanently ends immediate setup.
4. Collect `publish_nav` and `post_snapshot` calls for each enabled quorum. Call
   `refresh` after configuration, external feed or SAC changes, flag clears,
   and as time passes. Check the returned timestamp for freshness.

After setup, each queued action has one slot. Replacing a proposal restarts
its delay. Read `proposal(action)` for the payload and `eta = now + delay`.
Anyone can `execute(action)` at or after eta except for an admin transfer,
which requires `accept_admin()` by the nominee. The guardian can cancel
until execution. New safety writes invalidate pending clears of that flag.
NAV and snapshot submissions refresh the stored round. Emergency writes
store a conservative round using cached data without calling any feed or SAC.
Clearing a flag removes its bit but leaves the round at HALT or CAUTION until
a fresh evaluation is stored.

| Call | Authority | Result or effect |
| --- | --- | --- |
| `finalize_setup()` | admin | End setup and emit `setup_finalized` |
| `setup_finalized()` | public | `true` once setup has ended and every change waits for the delay |
| `set_asset(asset, config)` | admin | Queue `Configure(asset)` including role rotations and thresholds |
| `set_guardian(address)` | admin | Queue `Guardian` |
| `propose_admin(admin)`, `accept_admin()` | admin, then nominee | `Admin` always waits for the delay. Acceptance invalidates prior proposals |
| `cancel(action)` | guardian | Remove a proposal |
| `guardian_halt(asset)` | guardian | Immediate HALT |
| `revoke_publisher(asset, address)`, `revoke_attester(asset, address)` | guardian | Remove a role, invalidate pending configuration and halt immediately |
| `publish_nav(asset, publisher, nav, ts)` | listed publisher | Fresh positive quoted NAV, strictly increasing ts per publisher |
| `pending_nav(asset)` | public | Last rejected jump, cleared on acceptance or quote change |
| `post_snapshot(asset, attester, snapshot)` | listed attester | Replace liquidity data, nondecreasing ts per attester |
| `issuer_flag(asset, flag)` | issuer | Frozen or RedemptionsPaused, both HALT |
| `clear_issuer(asset)` | admin | Queue `ClearIssuer(asset)` |
| `admin_halt(asset, active)` | admin | Immediate halt or queue `Unhalt(asset)` |
| `set_challenge_flag(asset, active)` | registered challenge contract | Set or clear a challenge |
| `clear_challenge(asset)` | admin | Queue `ClearChallenge(asset)` while unregistered |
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
* CAUTION clamps the market median to the intersection of the agreeing
  votes' NAV bands. If the bands do not overlap, the guard halts. The allowed
  displacement rounds down to whole price units. A stale published NAV still
  participates in the comparison and clamp when convertible. If NAV is disabled
  or missing, or if FX conversion fails, CAUTION serves the last stored NORMAL
  price with `FALLBACK_PRICE`.
  The timestamp marks the current bucket, so the fallback price can be older.
  CAUTION without a NAV band or with a stale NAV becomes HALT if the last
  NORMAL is missing or older than `max_fallback_age_secs`. Age uses the exact
  ledger time of that NORMAL, independent of bucket replacement and refresh.
* HALT takes precedence. Only the report carries the last NORMAL or CAUTION
  price for diagnostics, or zero if there has never been one.

## Threat model

Contract flaws can bypass checks even with honest operators. Tests cover
cumulative NAV moves, source replacement, stale fallbacks, emergency writes
and competing challenge claims. Weak key management can also expose an
authorized key. The table assumes an honest setup, separate operators,
independent feeds and an active guardian monitoring the queue.

| Stolen key | What a thief can do | What limits the damage |
| --- | --- | --- |
| Admin | Halt, propose new roles, feeds or limits, request recovery | Delay and guardian cancellation. Source changes and loosened limits also need a full agreement window each when applied in sequence |
| Guardian | Halt, revoke publishers or attesters, cancel legitimate changes | No price input, grant or recovery authority. A thief can deny service, including by cancelling guardian rotation |
| NAV publisher | Submit false values or withhold votes. With quorum two or more, force CAUTION `NAV_DISAGREE`, which becomes HALT if it goes on until the accepted NAV passes its age limit, or shift an agreeing median by at most half of `nav_agree_bps` | A quorum batch is adopted only when every fresh vote agrees within `nav_agree_bps`, otherwise the accepted NAV stays. Rolling jump bound, pending jumps and independent market comparison |
| Attester | Understate liquidity or claim a deep market | Fresh quorum and fieldwise minima preserve a dissenting thin report |
| Issuer flagger | Force HALT | Only delayed admin action can clear the flag. SAC checks still apply |
| Challenge arbiter | Resolve a disputed Evidence claim at once, which ends its CHALLENGED CAUTION early and awards both bonds to either side | Acts only on disputed claims before the resolution timeout. Clearing removes only the CHALLENGED bit: the next refresh still applies every guard check, and the arbiter has no price input. Without the arbiter the flag ends anyway at `revealed_at + max_caution_secs` |

Use Stellar multisig accounts in production. Keep roles separate even where
the same address could be configured for several jobs. Require at least two
publishers and two attesters to prevent unilateral submissions. Quorum one
is a compatibility mode that trusts one initial NAV or liquidity report.
With a NAV quorum, and publishers and feeds that have sources of their own, one
stolen publisher key cannot lift HALT or CAUTION, walk the NAV or hide a real
NAV move. Our agent has used its own schedule for tUSTRY only since after the recorded
testnet runs; inputs that copy the accepted NAV let small false votes add up, to a
served price 0.50% too high in NORMAL and 5.81% in CAUTION before HALT with the two
deployed feeds (`stolen_nav_publisher_key_quorum2_walks_the_nav_when_inputs_copy_the_guard`).
A vote outside `nav_agree_bps` of the others
blocks adoption and shows `NAV_DISAGREE` until the publishers agree again or
the guardian revokes the key (which halts) and the admin reconfigures. A delay
only buys time for intervention. Compromised quorums, collusion and a
guardian that fails to intervene are outside these guarantees.

## AssetConfig

| Field | Meaning |
| --- | --- |
| `sources`, `fx` | Vec&lt;Feed&gt; for USD per token and USD per quote unit respectively. Use an empty FX list for USD. |
| `token`, `watch_holders` | Optional SAC address and Vec&lt;Address&gt;. A nonempty watch list requires a token. |
| `nav` | Option&lt;NavConfig&gt; with publishers, nav_quorum, max_age_secs, quote (Usd or Fx), expected_daily_accrual_bps, jump_tolerance_bps and nav_agree_bps. Changing quote or disabling NAV clears NAV history. |
| `thresholds` | max_fallback_age_secs, min_sources, max_dispersion_bps, nav_dev_caution_bps, nav_dev_halt_bps, snapshot_max_age_secs, min_volume_24h_usd, min_trades_24h and closed_move_bps. Halt threshold must be at least the caution threshold. |
| `schedule` | always_open bypasses the UTC schedule. weekday_mask selects opening days from Monday bit 0 to Sunday bit 6. Sessions include open_minute (0–1439) and exclude close_minute (0–1440). A lower close minute ends the session on the next UTC day. Equal endpoints are invalid. |
| `attesters`, `min_attesters`, `issuer`, `challenge_contract` | Address list, quorum, issuer address and optional challenge address. Challenge writes fail when unregistered. |

Configure NAV and market snapshots independently per asset.

* Set `nav: None` and use an empty `fx` list for an asset without issuer NAV.
  The guard skips NAV and FX checks, reports `nav_usd: None` and rejects NAV submissions.
* Set `attesters: []` **and** `min_attesters: 0` to disable market snapshots.
  The guard skips `SNAPSHOT_STALE` and `THIN_MARKET` and rejects snapshot submissions.
* For example, XLM with both checks disabled and `min_sources: 2` can start
  NORMAL on two fresh, agreeing SEP-40 and RedStone prices. If one expires,
  CAUTION reports `SOURCES_LOW | FALLBACK_PRICE` and serves the last stored
  NORMAL price. Without a recent NORMAL, the same shortage causes HALT.

Publishers must be distinct, as must attesters. Each enabled quorum must
be between one and its list length. Each fresh NAV vote counts once toward
a batch. At quorum the guard consumes the batch. If the highest and lowest
fresh votes differ by more than `nav_agree_bps` of the lowest, nothing is
adopted, the pending NAV is kept and the asset shows CAUTION `NAV_DISAGREE`
until a later batch agrees. Otherwise the guard takes the median and dates
it to the oldest vote. The accepted batch retains both extremes. The guard
reports the median in USD and checks the market against both extremes in
USD. Crossing either vote's caution or halt threshold triggers that state,
with HALT taking precedence. Within a 24-hour window, compare to the most recent
accepted NAV at or before the window start, or the first accepted NAV during
bootstrap. Also check the last acceptance. Both comparisons use ledger
acceptance times, prorated daily accrual and the configured tolerance.
A jump stays pending and leaves the accepted NAV and its age unchanged.

After setup, changing price feeds, FX feeds or the NAV quote starts
`SOURCE_CHANGE`. Enabling or disabling NAV also starts this window, as does
loosening a limit: a higher `nav_dev_caution_bps`, `nav_dev_halt_bps`,
`max_dispersion_bps`, `nav_agree_bps`, `jump_tolerance_bps` or
`expected_daily_accrual_bps`, or a lower `min_sources` or `nav_quorum`.
The guard holds the last NORMAL median during CAUTION, subject to the
fallback age limit and any stronger HALT. If there was no NORMAL, the old
USD NAV or median supplies the comparison only. A replacement with no
comparison point fails with `NoRound`. To exit, store agreeing observations
at most 300 seconds apart for 24 hours. All sources must be fresh and the
market and NAV checks must pass under the new limits throughout the window.
A failed observation or gap restarts the window.

With unchanged sources, FX and quote, a persistent market gap within the new
band can complete this window. Restoring the original feeds, quote and limits
clears a pending quarantine. For a replacement, each price and both NAV
extremes at each applicable FX rate must also agree with the original
reference within the smallest `nav_dev_caution_bps` applied during the window.
Another replacement during quarantine keeps that reference and strict band.

**Limit of the protection.** A stolen admin key can widen the band, wait
for quarantine to finish, then swap feeds using the wider band. This takes
two visible, timelocked changes and at least 48 hours of `SOURCE_CHANGE`
across the two windows. The guardian can cancel either proposal while it is
queued, before execution.

Each Feed has `max_age_secs: u64` and a `source`. All source and FX contract
addresses and the optional token must be contract addresses (`C…`).
`set_asset` rejects account addresses in these fields with `InvalidConfig`.
Configure independent feeds as each entry counts once. A sample is fresh
through its age limit.
Failed calls, missing values, future timestamps, nonpositive prices and
unrepresentable conversions are excluded. Scaling down truncates.

The host allows 100 contract calls inside each other, so behind enough callers
the guard itself still runs while every call it makes fails. `evaluate` and
`refresh` therefore fail as a whole, and store nothing, when calls failed and
no contract answered at all, unless the contract of the native asset answers.
Testnet and mainnet have that contract. On a network of your own, deploy it with
`stellar contract asset deploy --asset native`: without it a guard whose feeds
all trap or are gone cannot store HALT. The same holds for the watched token:
if it does not answer about a holder although it is a Stellar Asset Contract,
the call fails instead of reporting a freeze.

**Limit of this check.** It proves room for one more call. Two kinds of feed can
still be made to look dead by a stranger, which gives `SOURCES_LOW`,
`NO_SOURCES` or, with `min_sources` 1, the price of the other feeds alone:

* a feed that calls further contracts to answer, from a caller just deep enough
  to let the guard reach the feed but not the contract behind it. Chainlink's
  feed on Stellar is such a proxy, and the guard cannot read the contract behind
  it, so every Chainlink source stays exposed. So does a SEP-40 adapter in front
  of another oracle.
* a feed that asks an account of the caller's choice for its authorization.
  RedStone's `write_prices` and Reflector's `extend_asset_ttl` do. An account
  contract can call the guard at that moment, and the host lets nobody call back
  into the feed meanwhile.

Once a stranger has deployed the helper contracts, one transaction is enough for
either. A token whose sources are all such feeds, like our CETES and XLM, can be
halted by any stranger, again and again. A copy of the feed that only one fixed account can write, as
[`mirror`](#ustry-mirror) is, has neither problem: its reads call no other
contract and its write asks nobody but that account. Its price is then only as
good and as fresh as that writer. More sources help only if at
least one of them is not such a feed. One transaction can make several look dead
at once, for example Reflector and RedStone, the two sources of our XLM.

The next `refresh` from an ordinary caller stores a correct round. It does not
undo the rest:

* Once its 300 seconds are over, a bucket keeps the false HALT, and markets and
  options settle on these buckets.
* A running 24-hour `SOURCE_CHANGE` window starts again.
* A `LiveStateMismatch` challenge revealed at that moment is accepted and takes
  its reward. Repeated, this empties the challenge contract's reward pool. With
  such feeds set `reward` to 0 or keep the pool small.

| Source | Read |
| --- | --- |
| Sep40 { contract, asset } | lastprice(asset) and decimals() |
| RedStone { contract, feed_id: String } | read_price_data_for_feed(feed_id), U256 at 8 decimals, write_timestamp in ms divided by 1000 |
| Chainlink { contract, data_id: BytesN&lt;32&gt;, decimals: u32 } | latest_round(data_id, decimals), I256 answer, u64 round_id and timestamp |

`MarketSnapshot` carries `volume_24h_usd`, `trades_24h`,
`unique_traders_24h`, `depth_usd` and `ts`. Counts and basis points are u32.
Take the minimum of each field across all fresh distinct attesters. Below
`min_attesters` the snapshot is unavailable. Only volume and trades gate liquidity. NAV and snapshot writes reject future
timestamps. FX conversion multiplies NAV by the fresh FX median and rounds down.

## Reason bits

Combine flags with bitwise OR. Limits in basis points use strict greater-than
comparisons (10,000 bps = 100%). The constants are exported by the guard crate.

| Mask | Constant | Trigger |
| --- | --- | --- |
| 0x0001 | SOURCES_LOW | Positive fresh count below min_sources |
| 0x0002 | NO_SOURCES | Zero fresh prices, HALT |
| 0x0004 | DISPERSION | A fresh price too far from the median |
| 0x0008 | NAV_STALE | Required NAV missing or too old |
| 0x0010 | FX_STALE | No usable FX conversion for Fx |
| 0x0020 | NAV_DEVIATION | Absolute median deviation relative to USD NAV exceeds caution, HALT above halt threshold |
| 0x0040 | NAV_JUMP | Pending NAV exceeded the rolling or last-acceptance bound |
| 0x0080 | CLOSED_MARKET_MOVE | Closed and median moved too far from the last NORMAL price stored while open, if any |
| 0x0100 | SNAPSHOT_STALE | Required snapshot missing or too old |
| 0x0200 | THIN_MARKET | Volume or trades below minimum |
| 0x0400 | ISSUER_FREEZE | Frozen flag or watched SAC authorization not confirmed, HALT |
| 0x0800 | REDEMPTIONS_PAUSED | Issuer paused redemptions, HALT |
| 0x1000 | CHALLENGED | Active challenge |
| 0x2000 | ADMIN_HALT | Admin halt active, HALT |
| 0x4000 | FALLBACK_PRICE | CAUTION serves the last NORMAL price without a NAV band or during a source transition, or HALT reports a previous usable price |
| 0x8000 | SOURCE_CHANGE | Source agreement window pending |
| 0x10000 | REFRESH_REQUIRED | Safety write needs a fresh evaluation |
| 0x20000 | NAV_DISAGREE | The last quorum batch of NAV votes disagreed beyond nav_agree_bps, nothing adopted |

Events use the name as the first topic and the asset as the second, except
`initialized`, `setup_finalized` and `queued`. The latter carries the action and eta. The other names are `asset_configured`,
`nav_published`, `snapshot_posted`, `issuer_changed`, `challenge_changed`,
`admin_halt` and `state_changed`. The latter emits on the first stored round and
state transitions with state, reasons and bucket timestamp.

## Bonded challenges

Deploy `challenge` with an authorized `admin`. That admin calls `init(config)`
once. Supply the `guard` and SEP-41 `bond_token` addresses (tUSDC SAC for
the demo), the `arbiter`, and the amounts and windows below. Register this
contract as the asset's `challenge_contract` in the guard and store an initial
round. A commit requires a stored round and reads the live state before
taking the bond. To reject a stale observation, use
`commit_checked(challenger, asset, commitment, expected_round, expected_state)`.
It returns `RoundChanged` before transfer if the stored timestamp or state
changed, including a state change within one bucket. Keep registration in place so flag changes can succeed.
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
If the guard refuses a flag update, the contract emits `flag_failed` with the
asset and requested boolean. Reveal and settlement continue. If the caller left
no room to reach the guard, the whole call fails instead. A failed clear can
leave the guard flag set. If the guard drops this contract’s registration while flagged,
CAUTION persists (subject to HALT) until the guard admin queues
`clear_challenge(asset)` and someone executes it and refreshes the asset.

### Incentives and accounting

* `required_bond(asset)` starts at `base_bond`. For each unsettled commit
  or claim, and each non-refunded settlement committed less than `escalation_window_secs`
  ago, add `ceil(current * escalation_bps / 10000)` once. At 10,000 bps,
  three successive bonds are 1×, 2× and 4×. Call `expire` to close abandoned
  commits. A disputer matches the original bond even after escalation.
* The winner recovers their bond. In a dispute they also get half the
  loser's bond rounded down, with the rest going to the pool. Only a winning
  challenger gets `reward`, paid at settlement from the pre-slash pool.
  The first evidence reveal reserves the reward per `(asset, evidence_hash)` even if a copier
  settles first. Rejection or refund releases the slot to the next open
  reveal. Live mismatches pay once per `(asset, corrected round timestamp)`.
  Later wins recover the bond without another reward. A short pool pays its available
  balance and emits `pool_short`, even if empty. No top-up is owed later.
* Settlement and refunds credit `claimable(to)`. The recipient authorizes
  `withdraw(to)` to transfer the entire credit to that same address. If a
  trustline cannot receive, the credit remains available for retry.
* Set the bond above the value of forcing a false CAUTION. Allow for the
  likelihood of detection and for colluding parties recovering half the
  slash. Optimistic claims need active monitors or false evidence can win
  by default. Keep the reward below the cost of moving the live price
  yourself, or a challenger could manufacture a mismatch for profit.
  With a feed that a stranger can make look dead that cost is one transaction,
  see the limit under [AssetConfig](#assetconfig).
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

## USTRY mirror

`mirror` holds a copy of one mainnet USTRY price on testnet, written by our keeper
([agent/README.md](../agent/README.md#ustry-mirror)). One instance per price. The price is real, the feed is ours.

| Call | Authority | Result or effect |
| --- | --- | --- |
| `__constructor(writer)` | deployment | Fix the only account that may write. It cannot be changed |
| `set(data)` | writer | Store `price` (14 decimals) and the source's `timestamp`. The contract then stays live for at least 30 days, 60 at most |
| `lastprice(asset)` | anyone | The stored `PriceData` for `Other("USTRY")`. None for other assets and before the first write |
| `decimals()`, `writer()` | anyone | 14, and the writer's address |

`set` fails with `InvalidPrice` (1) for a price of zero or less, `FutureTime` (2) for a time later than the
ledger and `OlderTime` (3) for a time before the stored one. The contract does not know mainnet: whoever holds
the writer's key can store a false price.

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

1. Anyone can call `settle` from `expiry_ts`. For Guard, refresh during the bucket and settle after it closes.
2. Guard markets void without querying the oracle at or after `expiry_bucket_start + 63 × resolution`. The expiry bucket starts at `expiry_ts` rounded down to the resolution.
3. Before that cutoff, `settle` checks `round_at` from the expiry bucket forward, one bucket per whole resolution in `settle_window_secs`. The first completed bucket (end ≤ ledger time) whose final round is NORMAL determines the outcome, even at or after `expiry_ts + max_defer_secs`. A later refresh in the same bucket replaces the earlier round, so a NORMAL round replaced by CAUTION cannot settle. Missing, challenged and HALT rounds also cannot settle. With no match, the market defers with a reason before the deferral deadline and voids at or after it. A failed read or a wrong bucket leaves settlement deferred for retry until the history cutoff.
4. Sep40Only asks for `price(asset, expiry_ts)`. On None it accepts `lastprice` only within one resolution either side of expiry. It voids after the deferral deadline.
5. Winners receive both pools pro rata, rounded down without fees. Dust stays in escrow. Void or an empty winning pool refunds each user's full stake.

## Perpetuals and European calls

**CAUTION/HALT pauses liquidation / settlement** in Guard mode. The
`Sep40Only` twins use the raw feed. Both demos run the real guard and SAC
in the local host with mock prices, balances and ledger time. A 2% pump
liquidates a short and pays a call on the raw feed.

```sh
cargo build --manifest-path contracts/Cargo.toml --release --target wasm32v1-none -p perp_lite
cargo build --manifest-path contracts/Cargo.toml --release --target wasm32v1-none -p option_lite
cargo test --manifest-path contracts/Cargo.toml -p perp_lite naive_perp_liquidates_on_pump_guarded_refuses
cargo test --manifest-path contracts/Cargo.toml -p option_lite naive_call_pays_on_pump_guarded_defers
```

### perp_lite

| Call | Effect |
| --- | --- |
| `__constructor(admin)`, `create_market(admin, spec)` | Admin sets up a market with its own LP vault |
| `deposit(admin, id, amount)`, `withdraw(admin, id, amount)` | Trusted admin funds or withdraws up to the market’s LP balance |
| `open(user, id, is_long, collateral, size)` | User opens one position per market at the refreshed price on NORMAL |
| `close(user, id, min_payout)` | User closes at the served price on NORMAL or CAUTION if the payout meets the minimum |
| `liquidate(keeper, id, user)` | Keeper receives a fee only below maintenance on NORMAL. CAUTION/HALT returns `Liquidation::Err(LiquidationError::OraclePaused)` and emits `oracle_paused` |

Guard markets call `refresh(asset)` on every open, close and liquidation
and use that report’s state and price. Sep40Only reads `lastprice`.

`size` is entry notional in collateral base units. Long PnL is
`size × (mark − entry) / entry`, truncated toward zero. Shorts take the
opposite side. Maintenance and keeper fees use marked notional (size plus
long PnL). Rates use basis points, with 10,000 for 1× leverage. Losses
stop at collateral and fees at remaining equity. Open collateral is reserved
per token across markets and excluded from LP withdrawals and profit payments.
A profitable close returns collateral plus the profit available in that market’s
vault. If the payout in collateral base units is below `min_payout`, the call
fails with `PayoutBelowMinimum` and the position stays open for a retry after
a vault top-up. Pass zero to accept any payout. On a successful close, the
`profit_shortfall` event reports any unpaid profit by market and user.
The position closes with no further claim.

### option_lite

| Call | Effect |
| --- | --- |
| `__constructor(admin)`, `create_series(admin, spec)` | Admin writes up to `capacity` units and deposits `capacity × cap` |
| `buy(user, id, units)` | Buyer pays `premium_per_unit × units` before the expiry bucket starts |
| `settle(id)` | Anyone can settle from expiry, retry a deferral or trigger a void at the cutoff |
| `exercise(user, id)` | Buyer collects the capped cash payout or a full premium refund on void, once |
| `reclaim(admin, id)` | Writer takes the balance after reserving all buyer payouts or refunds |

Guard scans completed buckets from the expiry bucket onward and uses the
first NORMAL `round_at` in the window, with the same 32-bucket window limit and 63-bucket history cutoff
as prediction markets. Until the cutoff, a match settles even at or after
`expiry_ts + max_defer_secs`. Without a match the series defers before that
deadline and voids from then on. As with prediction markets, an incomplete
read defers settlement for retry. At the cutoff or later it voids without
querying the oracle. Sep40Only uses only
`price(asset, expiry_ts)` and voids after the deferral deadline.
Strike is in oracle units. Each unit pays the positive difference between
settlement price and strike, rounded down to collateral base units and
limited to `cap`. Premium and cap are in collateral base units.

## Lending at the lower price

`collateral_price` sits between a lending pool and the guard. Where the guard stops because
market and published value disagree, it answers the lower of the two. It has no admin, and its
settings are final. The rules hold for the tokens listed at deployment.

The *lower price* is the lowest of the market, the published value and a written-down value that
waits in the guard as `pending_nav`. A reading is *low* when the guard halts with the market below
the value, or when a waiting value is below the price about to be served. The first low reading
opens a memory. It keeps the lowest price of the fall and the lower price of every observation of
the last `window_secs`. Only a recovery ends it: `window_secs` of observations without a gap above
`max_gap_secs`, in which at least the guard's `min_sources` feeds were fresh, the feeds agreed and no
reading was low. Silence, too few fresh feeds, feeds that differ or a low reading start that period
again. The lowest price rises only with the end of the fall, or to the lowest of the window once the
wait below is over.

| Situation | `lastprice` answers |
| --- | --- |
| No memory, NORMAL or CAUTION | The guard's price at this moment (`evaluate`), never a stored round |
| No memory, HALT for `NAV_DEVIATION`, market above the value | The published value, at once. Nothing with `DISPERSION`, `SOURCES_LOW`, `NAV_JUMP`, `NAV_DISAGREE` or `SOURCE_CHANGE` |
| Memory, this reading is not low | As above, if the lowest price of the fall is within `max_drop_bps` of the highest of the window. Otherwise nothing |
| Memory, this reading is low | Nothing before `wait_secs`. Then the highest sample of the window, never above the value, under the same condition. Only `NAV_JUMP`, `NAV_DISAGREE` and `CHALLENGED` may accompany it |
| HALT for any other reason | Nothing |

`observe(asset)` needs no authorization. It refreshes the guard and adds a sample. **A keeper has
to call it every 300 s**, instead of the guard's `refresh`. The wait starts with the first low
reading in which the guard does not doubt the market. It ends after two buckets in a row that
are not low, or `max_gap_secs` without such a low reading. `low(asset)` shows the memory. Use
`lastprice` only: the other SEP-40 reads are the guard's, and its `prices` leaves out every round
in which this contract answered instead.

Deploy with `__constructor(guard, collateral, wait_secs, window_secs, max_gap_secs,
max_drop_bps)`. We use 7,200, 3,000, 900 and 1,000:

* **Gap, 900 s.** Three of the guard's 300-second buckets, so a keeper may miss one.
* **Window, 50 min.** A feed serves one false sample until its `max_age_secs`, 1,800 s here. The
  window must be longer than that plus the gap, or a single false sample could fill it. A trade that the
  feed repeats does fill it, see the next point.
* **Wait, 2 h.** It comes from reasoning about the attack, not from measured falls. **One false
  trade can carry a low price through it** if the feed repeats its last price with a new time while
  nobody trades. Reflector did so [for ten hours](../docs/evidence.md#one-trade-can-stand-for-hours)
  on 24 January 2026. On a feed that does not repeat, and with nobody else trading or observing,
  it takes two false samples for 1 hour, three for 2 hours and six for 4 hours. A wait of 43,200 s
  outlasts those ten hours, but a price can stand longer: the pool that Reflector's USTRY price
  follows today went up to [35.9 hours](../docs/evidence.md#where-the-market-price-comes-from) without
  a swap in 30 days and 69.4 hours in 90, and at most 86,400 s are accepted. **We do not recommend a
  longer wait:** it does not rule out the false price, and it delays or stops true liquidations, as
  the table below shows. The wait does not run while the guard says the market is closed, so it has
  to fit into one session.
* **Drop, 10%.** The answer can be a ninth above the market, plus the 0.5% that agreeing feeds may
  be off. A loan must still be worth less than the token, so this must stay below
  `1 - c_factor * l_factor` of the pool, 19% at 0.9 and 0.9.

**How fast a fall may be.** The drop limit stops the price while the market falls by more than 10%
within 50 minutes. A fall by a fixed amount an hour gets steeper in relation to the price the longer
it goes on. After a long wait the price is so low that a moderate fall is over the limit, and it stays
over it. The wait itself does not start again. We measured when Blend's pool lets a loan of 0.70 be
liquidated in full, with one feed. The value is 1.00, the speed is in percent of the starting price,
and the market goes on falling:

| Fall per hour | Wait of 2 hours | Wait of 12 hours |
| --- | --- | --- |
| 2% | at 0.76 | at 0.72 |
| 2.5% | not measured | at 0.66, a loss |
| 3% | at 0.75 | at 0.60, a loss |
| 4.9% | not measured | at 0.37, a loss |
| 5% | at 0.73 | **not before the fall ends** |
| 8% | at 0.70 | not before the fall ends |
| 9.5% and 10% | a price, but no full liquidation before the fall ends | not before the fall ends |
| 10.2% and more | **not before the fall ends** | not before the fall ends |

With 12 hours we measured up to 6%. The rows above that follow from the rule.

If the market falls by the same share of its current price every hour, both waits serve a price up to
11.5% an hour and none at 12%. With 2 hours the loan is then still covered at 11.5%. With 12 hours it
is covered at 2% and not at 3%.

What the deployer has to ensure, because the contract cannot check it:

* **The pool must not lend out a listed token.** The lower price of a debt is the unsafe one. In
  Blend set `l_factor` of its reserve to 0: borrowing it then fails. Every token that is not
  listed, such as the loan token, gets the guard's own answer, live if its round is older than
  600 s.
* **Do not list a token whose value is quoted in another currency** (`Quote::Fx`, our CETES). One
  false low exchange rate would lower its value at once, and the guard does not show the quote.
* **With two or more market feeds, set the guard's `min_sources` to at least 2.** With 1, one false
  feed beside a silent honest one counts as a recovery and gets a loan after about 85 minutes.
* **With a single market feed, set it to 1.** With 2, `SOURCES_LOW` never clears: a false high price
  gives no price instead of the value, and a fall never ends in a liquidation. One feed is right only
  if no second independent one exists and you accept that nothing contradicts it: a price held false
  for the wait, or for the window after a fall, is served. Do not list a copy of the same feed or the
  published value as the second. A copy adds nothing, and the value pulls the median: a market of
  0.95 beside a value of 1.00 is served as 0.995.
* Use a NAV quorum of two or more. With one, a stolen publisher key can write the value down,
  which stops loans at once and liquidates after the wait. The guardian has that long to halt.
* Do not list a token that trades more rarely than every `max_age_secs` of its feeds.
* Use a guard that refuses calls too deep in the call stack, as the one here does. Otherwise a
  stranger can keep loans stopped for the price of a transaction fee.

**What holds.** Once a fall has been observed, one false moment that the feeds do not repeat, or one
false feed beside honest ones, gets no loan against a price more than a ninth (with `max_drop_bps`
at 10%) above the lowest price observed, and liquidates nobody. A test attacks this at random.

The limits follow. In the examples the value is 1.00, the first number is the honest feed and the
second the false one. The halt band is `nav_dev_halt_bps`, 3% in our setup.

*Can cost lenders money*

* Market and value are false at the same price.
* A real fall that the value does not show and nobody has observed. A lifted market then gets a
  loan at about the value. One false feed is enough if the median lands in the band: 0.60 and
  1.40 give 1.00.
* A fall that goes on after it was observed. If a false feed hides the deeper price from every
  observation, that part counts as not observed: seen at 0.95, then 0.60 and 1.40 give 1.00.
* A market lifted in all feeds for the whole window: one trade if the feeds repeat it and nobody trades
  against it, otherwise two false samples. Without a keeper, four or five moments 900 s apart, even
  with honest trades in between.
* A fall faster than `max_drop_bps` per window. There is no price until it slows or ends. With the
  wait of 2 hours that is so from about 10% of the starting price an hour, with 12 hours from 5%.

*Can liquidate a borrower*

* A published value that is false, low and accepted by the guard. It is served at once. Only the
  publisher quorum and the guard's limit for one step bound it.
* A false low price through the whole wait. Without another trade, one trade is enough if the
  feeds repeat it. If they do not and nobody else observes, it takes three samples. With a keeper,
  one feed low all the time and the others once per `max_gap_secs`, then all feeds in every bucket
  of the last window.
* A market that has already stood more than the halt band below the value for the whole wait. A
  much lower false price then has to last only 50 minutes: one trade that the feeds
  repeat, or two samples, if nobody trades against them.
* A recovery that was only refreshed in the guard. It is missed if the guard's price is exactly
  the one before and another refresh in the same bucket replaces its round.

*Can block liquidations* (lenders carry the risk meanwhile)

* A borrower who lifts one feed for one moment in every window.
* Feeds more than `max_dispersion_bps` apart (1.1% for two feeds), too few fresh feeds or a closed
  market, for longer than the gap. The whole wait starts again. With one trade an hour, no
  liquidation came in two days.
* A value older than its age limit. The guard halts as `NAV_STALE`, as without this contract.

*Can block loans*

* Any fall or odd low sample of more than `max_drop_bps`: for at least 50 minutes, and if the
  keeper stops, for as long as nobody observes. An attacker or a thin market makes it last longer:
* **After one odd low sample, for as long as somebody likes and at almost no cost:** one feed 1.1%
  off for one moment every 50 minutes is enough. A loan that becomes unsafe inside the band
  cannot be liquidated in that time either.
* The same without anybody, where trades are rare: one odd sample of 0.70 in one feed and one
  honest trade an hour gave no price in two days. The way out is an uninterrupted window: in that
  market one extra honest trade between two hourly ones, with the keeper on, ended it.
* One false feed beside an honest one, if the median leaves the halt band. **Borrowing goes on
  during a false high price only if the market feeds agree on it.** Inside the band the guard
  serves about the value: 1.00 and 1.04 give 1.005.
* No fresh market price at all.

The tests run Blend's published pool Wasm with this contract as its oracle.

## Price playground

`playground` lets anyone put a false tUSTRY price into two mock feeds and see, in one
transaction, what three oracles would tell a lending pool. **No pool, token or balance is
involved.** The feeds, the guards and the NAV of 1.00 are ours, and the amounts are what a
pool with a collateral factor of 0.90 *would* lend against 1 tUSTRY.

| Call | Authority | Result or effect |
| --- | --- | --- |
| `__constructor(parts)` | deployment | Accept the admin role of both guards, end their setup and publish the first NAV |
| `attack(price)` | public, no signature needed beyond the fee payer's | Return an `Outcome` and emit it as the event `attacked`. The price is USD with 14 decimals, from 1 unit to 1,000 USD, otherwise `InvalidPrice` |

`Outcome` holds the price, the NAV, the collateral factor in basis points, the ledger time and
three answers with `would_lend` (rounded down):

| Answer | Oracle | At USD 10 |
| --- | --- | --- |
| `single_feed` | `lastprice` of one mock feed | 10, would lend 9 |
| `guard_without_nav` | The guard on both feeds, `nav: None` | 10 in NORMAL, would lend 9 |
| `guard_with_nav` | The same guard with a NAV of 1.00 | No price in HALT (`NAV_DEVIATION`), would lend 0 |

From 0.5% off the NAV the third answer is CAUTION with the price clamped to 0.995 or 1.005,
and from 3% it is HALT. Exactly 0.5% is still NORMAL and exactly 3% still CAUTION.

- **Same config.** Both guards take the limits of the live tUSTRY entry and differ only in the
  NAV. Three checks are off in both: market hours (`always_open`), market snapshots and the
  token freeze. With market hours the answer would depend on the time of the visit.
- **`evaluate`, not `refresh`.** `evaluate` stores nothing. A `refresh` during the attack would
  store the false price as the last NORMAL price of the guard without the NAV. The answer follows
  the guard's SEP-40 rule, so HALT serves no price.
- **After each call** both feeds hold 1.00 again, because the call sets them back before it ends.
  Anyone can also write to the mock feeds directly. The next call overwrites that first.
  Anyone can then call `refresh` on the guard without the NAV too. Its own status and `lastprice`
  show the false price until its next refresh, at the latest the daily one. `attack` is not
  affected: it sets the feeds itself and does not use the stored round.
- **NAV.** The first call after 24 hours sets the feeds to 1.00, publishes the NAV and refreshes both
  guards before the attack. The age limit is 4 days. Publishing in every call would write a new
  guard entry each time, and visitors who simulated together would make each other fail. If the 24
  hours end between a visitor's simulation and execution, that transaction fails without effect
  and has to be simulated again. The function in `web/src/data/playground.ts` does this once.
- **No keys.** The playground is admin of both guards and the only NAV publisher, and it has no
  function that uses the admin role. Guardian and issuer are the address of a mock feed,
  which cannot sign. So nobody can halt, change or repair the guards. A new deployment replaces them.

### After a long pause

Nothing has to run between calls. Entries that expire are archived, and the next call restores
them: the simulation lists them and the network restores them inside the same transaction.

| Entry | Expires on testnet |
| --- | --- |
| The price in each mock feed | 7 days after it was created or restored. Calls do not extend it |
| Playground and feed instances and code | 7 to 14 days after the last call |
| Guard instances, code and stored state | 30 to 60 days after the last call. A refresh of any guard with the same Wasm extends the code |

The visitor's account pays the rent. A normal call costs about 0.002 XLM. The largest payment comes
from the guard's code, for which 60 days cost about 340 XLM at testnet's rate on 2026-12-22. A
call after a year would pay about 370 to 380 XLM in all while the guards have stored few rounds, and about
397 XLM once both hold their full history of 64 rounds. Daily use fills it in 64 days, and a stranger
who calls `refresh` every 5 minutes in 5.3 hours. These amounts are calculated from local
measurements and that rate, not observed. Friendbot gives 10,000 XLM. One transaction can pay at most 429 XLM.
With a full history that leaves about 8%: if rent rises by more, the code has to be extended first in a transaction
of its own (`ExtendFootprintTTL`, or `RestoreFootprint` once archived), which anyone can send.

### Resources of one transaction

| | Limit | Normal call, on testnet | Call that publishes the NAV, local | Call after a year, local |
| --- | ---: | ---: | ---: | ---: |
| Instructions | 400,000,000 | 10.1 million | 20.8 million new, up to 30.2 million in daily use | 64.6 million |
| Disk read bytes | 200,000 | 0 | 408 | 71,364 |
| Write bytes | 132,096 | 696 | 5,548 new, up to 24,572 with a full history | 71,884 |
| Written entries | 200 | 4 | 23 | 32 |

The local columns come from the release Wasm in the SDK's test host. "New" is a deployment that has stored
almost no rounds; a full history is 64 rounds in each guard. The instructions after a year and the values
in daily use are from a second measurement with the deployed contracts' entries, which called once a day
for 500 days. After 800 more idle days, with a full history, a call wrote 90,916 bytes.

```sh
cargo test --manifest-path contracts/Cargo.toml -p playground
npm --prefix scripts run playground -- attack 10
npm --prefix scripts run playground -- deploy --replace
```

`attack` needs no key: it funds a new account with Friendbot. `deploy` does the same, keeps its key in memory
only and records the new IDs in `deployments/testnet.json`.
