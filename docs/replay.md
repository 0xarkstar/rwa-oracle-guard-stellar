# A year of real prices through the rules

**Question.** How often would the guard have left an honest USTRY borrower without a price, and would it have served the false price of 22 February 2026?

```sh
npm --prefix scripts ci        # once, needs the network
npm --prefix scripts run replay
```

The replay needs no network and no key and takes a few seconds. It prints:

```text
USTRY on Stellar mainnet, 2025-12-01 00:00 to 2026-12-22 21:00 UTC, 111420 observes

No price for the borrower      stops  minutes  longest
Demo settings                      2       65       60
Copies 1 min late                  3       80       65
Copies 2 min late                  3       80       65
Copies 3 min late                  3       80       65
Copies 4 min late                  3       80       65
Copies 5 min late                  3       80       65
Reflector read directly           31      295       60
Same, no round from 600 s         81      640       80
Value at most 1 hour old           2      370      365
One feed                           2       65       60
One feed, wait of 12 hours         2       65       60

Stops with the demo settings
2026-02-20 20:25  60 min  NO_SOURCES
2026-05-03 13:00  5 min  NO_SOURCES

22 February, market 106.73728: price served at the loans of 00:22:09 and 00:24:27
Observed every 5 minutes                            1.05792  1.05792
No observe since 00:10:30, values still published   1.05792  1.05792

The pool reads              at the two loans of 22 February   minutes without a price
Market price alone           106.73728  106.73728                                  65
Published value alone            1.05792  1.05792                                   0
Both, compared                   1.05792  1.05792                                  65

Served on a value over 1 h old                      61 observes, at most 6.5 h
Highest price served                                0.50% above the value
Market furthest below value                         0.72%, 2025-12-18 13:30
Observes with a fall in memory                      0
```

A stop is an unbroken run of observes after which a pool gets no price. Each observe counts for 5 minutes. Pools read the price live, so it can also be missing between observes: counted by the second, it was missing 3 times, for 66 minutes in total. The third time was 21 seconds on 29 March.

**For this token in this year the published value alone did as well.** A pool that reads it would not have used the false price either, and would never have been without a price. The comparison is for a team that insists on a market price, or for a token whose value can go stale. The three rows count what a pool gets every five minutes: the median of the market copies, the value as published, and the demo's rules. Blend [refuses a price](evidence.md#reading-the-guard) older than a day, which the value never was.

On 20 February Reflector wrote no round for an hour and a half. On 3 May its rounds had no USTRY price for half an hour.

The published value also stood still on 20 February, for 392 minutes. The guard went on using the old one, as its limit of four days allows: 61 observes served a price on a value more than an hour old. With a limit of one hour, borrowers would have had no price for 370 minutes instead of 65.

"One feed" puts the real feed in one place, with `min_sources` 1. Every observe gives the same answer as the demo settings, because the demo's two feeds are copies of this one. The wait of 12 hours instead of two changes nothing in this year, because there was no fall. What it changes in a fall is in the [contract documentation](../contracts/README.md#lending-at-the-lower-price).

## Conditions

- **Data.** Every update of Reflector's USTRY price and of the published value on mainnet, [recorded in this repository](../scripts/data/ustry/README.md). The market price is in USDC, the value in US dollars. The guard treats them as equal.
- **Rules.** The [guard](../contracts/guard/src) and [`collateral_price`](../contracts/collateral_price/src), as they are in this repository, written again in [TypeScript](../scripts/src/replay). [Tests](../scripts/test/replayRules.test.ts) give them cases of the Rust tests. The contracts themselves do not run here.
- **Settings.** Market feeds up to 1800 s old as in the [lending desk](../scripts/src/desk/config.ts) (the older tUSTRY demo uses 900 s) and a published value up to four days old. `collateral_price` with a wait of 7200 s, a window of 3000 s, a gap of 900 s and a drop of 1000 bps. The checks of market hours and trading volume are off.
- **Timing.** One observe every 300 s, 30 s after the five-minute mark. "Late" delays the copies of both prices.
- **Copies.** The guard reads copies that keep the last price when a round has none. A guard that reads Reflector itself gets no price from an empty newest round. "Same, no round from 600 s" also refuses rounds of 600 s or older, as we read the source of older Reflector versions.

## What this does not show

- It is not live operation. A keeper or a copy that stops is not in it.
- There is one real feed, in both places or in one, so it does not test two independent feeds.
- The settings were judged on this same year. It is no forecast, and it says nothing about other tokens.
- The market never fell more than 0.72% below the value, so no fall was ever remembered. The wait and the window after a fall are untested on real prices.
- It takes the published value as correct, also while it is old.

## In one sentence

> Replayed on USTRY's mainnet prices from 1 December 2025 to 22 December 2026, the demo's rules would have left borrowers without a price twice, for 65 minutes in total, counted at an observe every five minutes (3 times and 66 minutes counted by the second), and would never have served the false $106.74 of 22 February; this is a replay and not live operation, with one real feed used twice through a copy that keeps its last price for up to 30 minutes, settings judged on the same year, a published value taken as correct and used for up to four days (6.5 hours on 20 February), and no fall that would have tested the wait.
