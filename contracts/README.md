# RWA oracle guard

Testnet prototype for Soroban. Each asset has a USD reference price, a state
and a bit mask explaining the state. A protocol can use the SEP-40 reads alone
or inspect the full report before accepting a price.

## Build and run

From the repository root, with Rust installed through rustup, run

```sh
cargo test --manifest-path contracts/Cargo.toml
cargo build --manifest-path contracts/Cargo.toml --release --target wasm32v1-none -p guard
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
| `base()`, `assets()` | public | Other(USD), Vec&lt;Asset&gt; in registration order |
| `decimals()`, `resolution()` | public | 14 and 300 (u32) |
| `last_timestamp()` | public | Latest stored bucket across all assets, initially 0 |
| `lastprice(asset)` | public | Option&lt;PriceData&gt;, **None on HALT** or before the first stored round |
| `price(asset, timestamp)` | public | Option&lt;PriceData&gt; for the timestamp rounded down to the 300-second bucket start, None for missing or halted rounds |
| `prices(asset, records: u32)` | public | Option&lt;Vec&lt;PriceData&gt;&gt; from the last records slots, newest first, omitting halted slots, None if empty |

The history holds 64 distinct buckets per asset. Storing another round in the
same bucket replaces its price. The last NORMAL, last open-market NORMAL and
last usable prices survive replacements and eviction.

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

## What is mocked

`mocks.wasm` implements all three feed read interfaces in one demo contract.
Anyone can set prices with `set_sep` (shared decimals per instance), `set_red`
and `set_chain`. Tests use synthetic NAV, liquidity, roles, ledger time and
challenge flags. The freeze test uses the SDK host's Stellar Asset Contract
and its real authorization calls. No live market data, challenge adjudication
or off-chain attestation service is included.
