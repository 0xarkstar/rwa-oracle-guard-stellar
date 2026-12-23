# RWA Oracle Guard

On 22 February 2026, [one trade of 0.05 USTRY for 5.35 USDC](https://horizon.stellar.org/transactions/60fe039e96e88402d175c8de68e80651874ab125880dd384a1636914ba95bef1) on Stellar's exchange priced that US treasury token at $106.74 instead of about $1.06. Twelve minutes later the YieldBlox pool, which read only that market, lent [1,000,197 USDC](https://horizon.stellar.org/transactions/ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff) and then [61.2 million XLM](https://horizon.stellar.org/transactions/3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657) against it.

[BlockSec](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain) puts the loss above $10 million and the cause in the pool's oracle configuration, not in Blend's core contracts. [Rekt](https://rekt.news/yieldblox-rekt) reports that Script3, the team behind Blend, announced full compensation of depositors. We do not know if it was paid.

A team that opens a pool chooses its price contract. This one compares a token's market price with its published value: what the issuer says one token is worth. When the market feeds agree on a price more than 3% higher, the pool lends on the published value.

- **[Try the same price now](https://0xarkstar.github.io/rwa-oracle-guard-stellar/)** in the browser. No wallet, no real money.
- **The cost:** while the market is more than 3% lower, nobody can borrow or be liquidated for at least two hours. Nor is there a price while the market feeds are silent, or disagree beyond 3%. [More](#what-it-costs)
- **To adopt it:** for USTRY, the prices a new pool needs are on mainnet today: one market feed and a published value. Still needed: an audit, a price copy and a keeper. But one false low trade can liquidate borrowers. [What it takes](#what-adopting-it-takes)

It is an unaudited testnet prototype.

## Try it

Three pools differ only in the price they trust. Choose a price, and one transaction asks all three for the same loan. Two tries, 23 December 2026, token at $1.08:

| The pool trusts | [False price of $10.00](https://stellar.expert/explorer/testnet/tx/f8ad6c74eb7674242f68752eee311fb02fa3a49777a58becb64f1283d5c29d00) | [Staged real fall to $0.50](https://stellar.expert/explorer/testnet/tx/2e320aca82126fd37f3a4a6c0b6fcc0cb2b9570207f46519cf83d77a82322166), value not updated |
| --- | --- | --- |
| Market price | **lent 971,990** against 129,967 | refused |
| Published value | refused | **lent 105,411** against 60,000 |
| Both, compared | refused, but lent 105,272 to an honest request | refused, and an honest request for 48,600 too |

Amounts are demo dollars, loan against true collateral worth. An honest request stays within 81% of that worth, so the fallen price covered the last one. An [earlier film](https://0xarkstar.github.io/rwa-oracle-guard-stellar/demo.mp4) shows other pools and an older rule.

## How it decides

| Market price against published value | Price the pool gets |
| --- | --- |
| Within 0.5% | The market price |
| 0.5% to 3% away | A price within 0.5% of the published value |
| More than 3% above | The published value |
| More than 3% below | None until the fall has been watched for two hours. Then the highest price of the last 50 minutes, if all lie within 10% of it |
| No fresh feed, or more than 3% away with too few fresh feeds or feeds over about 1% apart | None |

[All rules](contracts/README.md#lending-at-the-lower-price)

**Why not simply use the published value alone?** It ignores a false market price and avoids the waiting below. But it can be old, as in the staged fall. It has happened: [xUSD](https://coinshares.com/corp/insights/the-node/edito-07-11-25/) traded at $0.26 while its oracle said $1.27, and [RLP](https://blockworks.com/insights/defi-rating-agency) at $0.52 while its oracle said $1.29. Neither is a treasury or on Stellar. For treasuries the argument is weaker: in a year USTRY's market was never more than [0.72% below](docs/replay.md#what-this-does-not-show) its value.

## What it costs

- **Waiting.** Without a price borrowers can only repay or add collateral.
- **Late liquidation.** Liquidations stop, so lenders carry the risk of a real fall.
- **Upkeep.** A keeper runs every five minutes.

**How often?** Replayed on USTRY's real prices from 1 December 2025 to 22 December 2026, the rules would have left borrowers without a price twice, for 65 minutes, because the feed had none. February's false price was never served. One feed gives the same figures as the demo's two copies. The copy keeps the last price for 30 minutes: read directly, 31 times, 295 minutes. No fall tested the wait ([conditions](docs/replay.md)).

## Who can use it today

New pools. Nobody outside this project uses it. We tested USTRY only. For CETES and TESOURO the rule for a fall [must not be used](contracts/README.md#lending-at-the-lower-price) if the guard converts pesos or reais.

Five mainnet pools list USTRY. Etherfuse reads the published value; Orbit, YieldBlox, Blent Covered and YieldBlent read the market price. None compares them. On 22 December 2026 they held [under $10,000](docs/evidence.md#state-of-the-seven-pools) of the three tokens, and four refused loans. In Blend's published code an existing pool [cannot change its price contract](docs/evidence.md#a-pools-oracle-address-is-fixed).

## What adopting it takes

**One market feed is enough for USTRY, at a price.** A false low price that nobody trades against can liquidate borrowers after the wait. A false high price held for 50 minutes after a fall gets a bad loan, whatever the wait. On 24 January 2026 one $0.04 trade's price [stood for ten hours](docs/evidence.md#one-trade-can-stand-for-hours). Today the price follows [an Aquarius pool](docs/evidence.md#where-the-market-price-comes-from) of $2.2 million, whose last swap was up to 35.9 hours old in 30 days and 69.4 in 90. **We do not recommend a longer wait.** At 12 hours a fall of 5% an hour is [not liquidated until it ends](contracts/README.md#lending-at-the-lower-price); at two hours that starts at about 10%. A second independent feed [is better](docs/limits.md), but we found none. Our scripts cover testnet only.

1. **Deploy** the [guard](contracts/README.md#deployment-order) with `min_sources` 1, a [copy](contracts/README.md#ustry-mirror) of Reflector's feed and two publishers of the value, each of the three with its own key. [On mainnet](docs/evidence.md#one-market-feed) they can read a contract of unknown operator, and RedStone, up to 12 hours old and not shown to be independent. Register the loan token with its own feeds. Put [`collateral_price`](contracts/README.md#lending-at-the-lower-price) in front (final settings).
2. **Create the pool** with `collateral_price` as its oracle, and do not let it lend out the collateral token. Blend's published code runs unchanged: it reads SEP-40 oracles.
3. **Keep it running.** Post the value, update the copy and call `observe` every five minutes.

## Run it yourself

With Node.js 22.12 or newer:

```sh
git clone https://github.com/0xarkstar/rwa-oracle-guard-stellar
cd rwa-oracle-guard-stellar
npm run demo
```

More: [all tests](AGENTS.md#test), [your own deployment](docs/run-it-yourself.md).

## What is real and what is staged

Real: Blend's pool code, the testnet transactions, and the two starting prices, copied from mainnet. Staged: the tokens have no backing, the pools and accounts are ours, and one transaction writes your price into the demo's feeds, asks for the loans and undoes both. [Full list](docs/evidence.md#what-is-mocked), [contracts](docs/evidence.md#the-lending-desk).

## Limits

These can cost someone money:

- **Both prices false together** get through if the published value moves in small steps, about 0.2% a day, or if both are false and low for two hours. A sudden false high value is not accepted.
- **A real fall that nobody recorded** can be hidden by a lifted market price. Someone has to call the contract every five minutes.
- **A false low price can liquidate a borrower** if it lasts through the two hours. One trade can be enough: Reflector [repeats its last price](docs/evidence.md#one-trade-can-stand-for-hours) while nobody trades. After a real fall that has already lasted two hours, 50 minutes are enough. A pool on the published value alone does not have this risk.
- **The two market feeds can disagree.** Near the published value the pool then still lends, at a price within 0.5% of that value. Further away it has no price, and after more than 15 minutes the two-hour wait starts again. The demo writes the same price into both feeds, so it does not show this.

**[All known limits](docs/limits.md)**: a false low published value can liquidate too, and borrowers can hold up liquidations.

## More

Earlier parts, on testnet: [bonded challenges](docs/evidence.md#contract-judged-challenge) against the guard, an [agent](agent/README.md) that files them, a [paid signal](x402/README.md) over x402, [example consumers](contracts/README.md#binary-prediction-markets) such as a prediction market, and a [price playground](docs/evidence.md#price-playground).

<details>
<summary><b>An earlier recorded attack, 22 December 2026</b></summary>

This run used other pools and an older rule, which gives no price at all when the two are far apart.

<!-- blend-result:start -->
On 22 December 2026 we staged this attack on testnet. The token is tUSTRY, our demo treasury token. Its issuer's value was $1.00.

The attacker first bought all 9 tUSTRY that our market maker offered, for 9.14 demo dollars. Then it traded a little tUSTRY between two accounts of its own at $10.00, and both price feeds reported $10.00. For about six minutes nobody else offered any, including our market maker. An active one makes this attack harder.

Three lending pools with the same code and settings got the same request: lend 95 CETES, a test version of a Mexican treasury token, against 1 tUSTRY. At honest prices that is a loan of about $5.70 against $1.00.

| What the pool reads | Price it got | Answer |
| --- | --- | --- |
| One price feed | $10.00 | [lent 95 CETES](https://stellar.expert/explorer/testnet/tx/77e33f9550cb9f39b2992330bd6e942e846a7421faa08976a53fe7afcc3eff08) |
| Two price feeds, compared by our guard without the issuer's value | $10.00 | [lent 95 CETES](https://stellar.expert/explorer/testnet/tx/b18b5bd19b279f37c04ef9056447a6e3eca07c77029e05a22ced378f02ff9969) |
| Two price feeds and the issuer's value, compared by our guard | none | [**refused**](https://stellar.expert/explorer/testnet/tx/4a7f280f2e102d1386efda84978ea2f880689d1d2ae721be84772f84ad7b97ae) |

The lender was left $4.70 short in each of the first two pools and lost nothing in the third. After the price had recovered, the third pool [lent 5 CETES](https://stellar.expert/explorer/testnet/tx/db935a5880dfc705237984b5db19b45058d7a7e0b640ccada78c64acace93fec) to another account.

We played every part. Both feeds are mocks, and our script wrote the price of the attacker's trade into them. The second pool uses a copy of our guard without the issuer's value. The pools are our own instance of Blend's published code, the [same code](docs/evidence.md#state-of-the-seven-pools) that three pools on mainnet run. See the [details](docs/evidence.md#three-pools), the [record](runs/blend-nav-1797946403995.json) and the [limits](#limits).
<!-- blend-result:end -->

</details>

## About

Built for Stellar Hacks: Full Orbit. The first commit is from 2026-12-19. It was written with AI coding tools (Claude Opus 5.5 and 5.6, Claude Sonnet 5.6, OpenAI Codex, OpenCode, DeepSeek V4.1 Flash, Muse Ember 1.1) under human direction, and commit trailers name most of them. Licensed under [Apache-2.0](LICENSE).
