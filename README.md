# RWA Oracle Guard

Borrow against a tokenised US treasury on Stellar's test network, then try to empty the pool with a false price. Our pool compares the token's market price with its published value. When they are more than 3% apart, it does not lend on the higher one.

**[Try it in the browser](https://0xarkstar.github.io/rwa-oracle-guard-stellar/)**. No wallet and no real money. This is an unaudited testnet prototype.

## Three pools, two kinds of wrong price

Three lending pools have the same code and settings, and each holds 2,000,000 demo dollars (dUSD). They differ only in the price they trust. You pick what goes wrong, and one transaction asks all three for the same loan. Two recorded tries from 23 December 2026, when the token was worth about $1.08:

| The pool trusts | [False high price](https://stellar.expert/explorer/testnet/tx/f8ad6c74eb7674242f68752eee311fb02fa3a49777a58becb64f1283d5c29d00): the market says $10 | [Real fall](https://stellar.expert/explorer/testnet/tx/2e320aca82126fd37f3a4a6c0b6fcc0cb2b9570207f46519cf83d77a82322166): the market drops to $0.50, the published value has not followed |
| --- | --- | --- |
| Market price only | **lent 971,990 dUSD** against collateral worth 129,967 | refused |
| Published value only | refused | **lent 105,411 dUSD** against collateral worth 60,000 |
| Both, compared | refused, but lent 105,272 to an honest request | refused, and an honest request for 48,600 too |

An honest request asks for at most 81% of what the collateral is really worth, the pool's normal limit. The last cell is the price of this safety: even a loan that the fallen price still covers is refused. When the market falls more than 3% below the published value, the pool cannot know whether the fall is real, so it has no price until the fall has been watched for two hours. Then it uses the highest price of the last 50 minutes, if all of them lie within 10% of it.

## Why compare

**A market price can be false.** In February 2026 [one trade of 0.05 USTRY for 5.35 USDC](https://horizon.stellar.org/transactions/60fe039e96e88402d175c8de68e80651874ab125880dd384a1636914ba95bef1) priced that treasury token at about $107. Twelve minutes later a pool on Stellar lent [1,000,197 USDC](https://horizon.stellar.org/transactions/ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff) against it, then [61.2 million XLM](https://horizon.stellar.org/transactions/3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657) ([BlockSec's account](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain)).

**A published value can be old.** Two cases on other chains, neither a treasury token:

- **xUSD, November 2025.** It traded at $0.26 while $107 million of it "sat as collateral with the oracle hardcoded at $1.27" ([CoinShares](https://coinshares.com/corp/insights/the-node/edito-07-11-25/)).
- **Resolv, March 2026.** The oracle for its RLP token "reported $1.29 while the market cleared at $0.52" ([Blockworks](https://blockworks.com/insights/defi-rating-agency)).

**Do traders not correct a false price?** Often, but someone has to be there. On 22 December 2026 [one account](docs/evidence.md#who-can-use-it-today) held 99.6% of the USTRY offered for USDC on Stellar's exchange. In February the false price was [still in the feed](docs/evidence.md#price-jump-limits) when the loans went out.

## How to run

You need Node.js 22.12 or newer, no key and no wallet.

```sh
git clone https://github.com/0xarkstar/rwa-oracle-guard-stellar
cd rwa-oracle-guard-stellar
npm run demo
```

This builds the page and prints a local address to open.

To test:

```sh
npm --prefix agent ci && npm --prefix scripts ci && npm --prefix x402 ci && npm --prefix web ci
npm --prefix agent test
npm --prefix scripts test
npm --prefix x402 test
npm --prefix web test
cargo test --manifest-path contracts/Cargo.toml
```

The last line needs Rust through rustup. [Running your own copy](docs/run-it-yourself.md) covers keys and deployment.

## How it works

```mermaid
flowchart LR
  market["Market price<br/>(two feeds)"] --> guard{"Guard:<br/>do they agree?"}
  value["Published value"] --> guard
  guard --> lower["Lower price,<br/>or none"]
  lower --> pool["Lending pool"]
```

- **Market within 0.5% of the published value:** the pool gets the market price.
- **Between 0.5% and 3% away:** it gets a price held within 0.5% of the published value.
- **Market more than 3% above:** it gets the published value.
- **Market more than 3% below:** it gets no price for two hours, as described above.

After a fall the pool also waits for steady prices before it lends again. No price means no new loan. The pools run Blend's published code unchanged, because their price contracts answer [SEP-40](docs/evidence.md#reading-the-guard), Stellar's common interface for price oracles. The rules are in the [contract documentation](contracts/README.md#lending-at-the-lower-price).

## Who can use it today

Few, and nobody outside this project does yet. It needs a token with both prices on chain. We found three on Stellar: USTRY, CETES and TESOURO, [worth about $14.5 million](docs/evidence.md#who-can-use-it-today) on 22 December 2026.

The demo and the replay use USTRY only. CETES and TESOURO are valued in pesos and reais. The rule for a fall [must not be used](contracts/README.md#lending-at-the-lower-price) where the guard converts such a value itself, because one false exchange rate would lower it at once.

It is meant for products that lend against such tokens. [Templar's app](https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/), for example, "currently lets you borrow against deJAAA, deJTRSY, CETES, and USTRY". We have not spoken to Templar or checked whether it could use the guard.

A new Blend pool can name the guard when it is created. An existing one [cannot change its oracle](docs/evidence.md#a-pools-oracle-address-is-fixed). Two pools by Precept read a proxy that can switch its sources, but we found no market price for their tokens.

## What it costs

- **Waiting.** While there is no price, nobody can borrow, and nobody with a loan can take collateral out. Repaying and adding collateral still work.
- **Late liquidation.** Liquidations stop too, so after a real fall the lenders carry the risk until the price returns.
- **How often?** Replayed on USTRY's real prices from 1 December 2025 to 22 December 2026, these rules would have left borrowers without a price twice, for 65 minutes in total. They would never have served February's false price. This is a replay, not live operation, and no fall in that year tested the two-hour wait ([conditions](docs/replay.md)).

## Limits

The [contract documentation](contracts/README.md#lending-at-the-lower-price) explains the first six and lists rarer cases.

- **Both prices false together** get through if the published value moves in small steps, about 0.2% a day, or if both are false and low for two hours. A sudden false high value is not accepted.
- **A real fall that nobody recorded** can be hidden by a lifted market price. Someone has to call the contract every five minutes.
- **A false low price can liquidate a borrower** if it lasts through the two hours. Three false samples are enough if nobody else trades or records prices. After a real fall that has already lasted two hours, 50 minutes and two samples are enough. A pool on the published value alone does not have this risk.
- **A false low published value can liquidate a borrower too**, even if the market never moves. Up to about 0.2% a day counts at once. A larger step stops new loans at once and counts if it stays for two hours. Two independent publishers who must agree make this harder. The demo has one.
- **Liquidations can be held up** by a borrower who lifts one feed for a moment every 50 minutes, or by a fall that is too fast (12% an hour in our test).
- **Loans can be blocked at almost no cost.** After one odd low price, moving one feed by 1.1% every 50 minutes is enough.
- **The two market feeds can disagree.** Near the published value the pool then still lends, at a price within 0.5% of that value. Further away it has no price, and after more than 15 minutes the two-hour wait starts again. The demo writes the same price into both feeds, so it does not show this.
- **Strangers can make some feeds look dead.** This [affects](contracts/README.md#assetconfig) RedStone and Reflector when a guard reads them directly. If all sources of a token are such feeds, any stranger can stop its price again and again. If not, the guard goes on with fewer sources.
- **Reflector's feed can be empty.** It gives no price when its newest round has none for the token. A real pool needs a copy that keeps the last price for a limited time. That copy is only as good as its writer.
- **We do not know who runs the published value.** The mainnet contract follows the public price of the issuer, Etherfuse, but Etherfuse [does not list it](docs/evidence.md#mainnet-price-sources).
- **One job and one key keep the demo alive.** A scheduled job on GitHub copies both prices to testnet with one key. Once the market copy is 30 minutes old, the comparing pool stops lending. If the key is stolen, both prices can be false.
- **USDC is not the dollar.** The market price is in USDC and the published value in dollars. If USDC loses its peg, the two differ although the token is fine.

[More limits](docs/evidence.md#limits-of-the-parts), such as stolen keys and thin markets, are in the evidence.

## What is mocked

The tokens, pools and accounts are ours, and the tokens have no backing. The two prices are copied from Stellar's main network. The false price and the fall are staged: our contract writes the price you choose into the demo's feeds, asks for the loans, then pays them back and restores the prices in the same transaction. [Full list](docs/evidence.md#what-is-mocked) and [contract addresses](docs/evidence.md#the-lending-desk).

## Also built

These are earlier parts, on testnet with demo tokens of their own.

- [Challenge](docs/evidence.md#contract-judged-challenge): anyone can bond money on a claim that the guard is too lenient, and the contract checks it.
- [Agent](agent/README.md): refreshes prices and files challenges.
- [Paid signal](x402/README.md): sells the guard's last report for $0.01 per request over x402.
- [Example consumers](contracts/README.md#binary-prediction-markets): a prediction market, perpetuals and options that read the guard.
- [Price playground](docs/evidence.md#price-playground): an earlier attack without a pool, sent from a terminal.

<details>
<summary><b>An earlier recorded attack, 22 December 2026</b></summary>

This run used other pools and an older rule, which gives no price at all when the two are far apart. An [earlier recording](https://0xarkstar.github.io/rwa-oracle-guard-stellar/demo.mp4) shows it (2:30, silent).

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
