# RWA Oracle Guard

A price guard for tokenised real-world assets on Stellar, such as treasury bills. Lending pools and other protocols read their price from it.

**[Open the live page](https://0xarkstar.github.io/rwa-oracle-guard-stellar/)** or **[watch the film](https://0xarkstar.github.io/rwa-oracle-guard-stellar/demo.mp4)** (2:30, silent).

https://github.com/user-attachments/assets/cbec1f5d-98d9-4948-9d4c-9634161685b4

Several price feeds can agree and still be wrong, if they repeat the same thin market. This guard therefore also compares the market price with the value that the token's issuer publishes, the net asset value (NAV). If the two are too far apart, it returns no price and a lending pool cannot lend on it.

A false price has done damage on Stellar before. In February 2026 [one trade of 0.05 USTRY for 5.35 USDC](https://horizon.stellar.org/transactions/60fe039e96e88402d175c8de68e80651874ab125880dd384a1636914ba95bef1) priced that treasury token at about $107. Within 15 minutes one account borrowed [1,000,197 USDC](https://horizon.stellar.org/transactions/ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff) and [61.2 million XLM](https://horizon.stellar.org/transactions/3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657) from a lending pool that accepted USTRY as collateral. [BlockSec describes the incident](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain).

## Two feeds agree on a false price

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

## Why not just several oracles?

A second feed helps only if it does not repeat the first one's market. In the run above both feeds carried the same trade, so comparing them showed nothing. The issuer's value does not come from that market.

On 22 December 2026 we [read seven lending pools on Stellar mainnet](docs/evidence.md#mainnet-price-sources). Four take the prices of their real-world assets from the Stellar DEX alone, as the pool in the February incident did. Three take them from a published value alone, such as the issuer's. The February trade could not have moved those three, but none of the seven compares a published value with a market price. That is what this guard does.

**Little depends on DEX prices of these assets today.** The four pools hold about $2,100 of them [in total](docs/evidence.md#state-of-the-seven-pools). The guard is for new pools: a Blend pool's oracle address [is fixed when the pool is created](docs/evidence.md#a-pools-oracle-address-is-fixed).

**Would a limit on price jumps be enough?** It can stop a sudden tenfold price, and our run did not include one. But it only compares with past prices, so [small steps](docs/evidence.md#price-jump-limits) can move it. The pool in February had a 10% limit. Its rule refuses a false price once and accepts it five minutes later if the feed repeats it. The feed reported $106.74 twice, then the loans went out. Our guard has no jump limit while the market is open.

## Try it

The page is [live here](https://0xarkstar.github.io/rwa-oracle-guard-stellar/). To run it on your own machine you need Node.js 22.12 or newer, but no key and no wallet.

```sh
git clone https://github.com/0xarkstar/rwa-oracle-guard-stellar
cd rwa-oracle-guard-stellar
npm run demo
```

The last command builds the page and prints a local address to open. The page starts with the three pools above. A chart below them follows the run step by step, up to the price back at $1.00.

Under "Try the attack" you pick a false price and press one button. Your browser sends it to testnet in one real transaction, from a new account with free test money, and links to that transaction. The page then shows what three oracles answer:

- One feed, and the guard without the issuer's value, pass your price on.
- The guard with the issuer's value of $1.00 returns no price when yours is more than 3% away, such as $10.00.
- Between 0.5% and 3% away it returns a price held within 0.5% of the issuer's value. Closer than that, such as $1.004, it returns yours.


[Our contract](contracts/README.md#price-playground) writes your price into two mock feeds, asks the three oracles and sets the feeds back. No lending pool is involved, so the amounts are what a pool would lend. The checks for market hours and for a thin market are off here, so the answer does not depend on when you visit. The same call from a terminal, and [one we sent](https://stellar.expert/explorer/testnet/tx/2ef8c75f12adae2d0435259e11b744a2b3fb7bfbf4f83504e0b91cc67746ca32):

```sh
npm --prefix scripts ci
npm --prefix scripts run playground -- attack 10
```

To read the deployed guard's state and run the tests:

```sh
npm --prefix scripts run status
npm --prefix scripts test
npm --prefix agent ci && npm --prefix agent test
npm --prefix x402 ci && npm --prefix x402 test
npm --prefix web ci && npm --prefix web test
cargo test --manifest-path contracts/Cargo.toml
```

The last line needs Rust through rustup. [docs/evidence.md](docs/evidence.md) lists test counts, contract addresses and transactions, and [what it leaves out](docs/evidence.md#not-listed). [docs/run-it-yourself.md](docs/run-it-yourself.md) shows how to deploy your own copy and repeat the attacks.

## How it works

```mermaid
flowchart LR
  feeds["Price feeds"] --> guard
  nav["NAV publishers"] --> guard
  market["Market snapshot:<br/>trades and volume"] --> guard
  issuer["Issuer:<br/>freeze, redemptions"] --> guard
  guard{"Guard contract"} -->|"price, or none"| users["Lending pools,<br/>perps, options,<br/>prediction markets"]
  watcher["Watcher agent"] -->|"refreshes prices"| guard
  watcher -->|"bond and evidence"| challenge["Challenge contract"]
  challenge -->|"flags a bad price"| guard
```

At each refresh the guard asks these questions, as far as they are set up for the asset:

- Are there enough fresh prices, and do they agree with each other?
- Is the market price close to the issuer's value (NAV), and is that value recent?
- Did that value move more than its expected daily growth plus a tolerance?
- Were there enough trades in the last 24 hours to trust the market price?
- Did the price move while the asset's market was closed?
- Has the issuer frozen the token or stopped redemptions?

For tUSTRY, a market price more than 0.5% from the NAV gives `CAUTION` and more than 3% gives `HALT`. These and the other limits are set per asset in [guardConfig.ts](scripts/src/deploy/guardConfig.ts). The [contract documentation](contracts/README.md#reason-bits) lists every reason the guard can report.

| State | Price returned | Perpetuals | Options and prediction markets | Lending pool |
| --- | --- | --- | --- | --- |
| `NORMAL` | median of the feeds | everything works | settle | lends |
| `CAUTION` | median held near the NAV, or the last normal price | closing only, no opening or liquidation | wait for a normal price | lends at the returned price |
| `HALT` | none | paused | wait for a normal price | refuses loans against the asset |

Options and prediction markets stop waiting at a deadline and refund. The three example consumers are in [contracts/](contracts/README.md#binary-prediction-markets). The lending pools run Blend's published code unmodified. They see only the price, not the state.

## What else it does

**One stolen NAV key is not enough.** Two publishers must agree on tUSTRY's value within 0.1%. In a [test with one stolen key](runs/stolen-nav-key-1797721697333.json) a [vote 5% too high](https://stellar.expert/explorer/testnet/tx/ebfb32256a6d86e0b52c59990c68c0ed23fab8fae1edbc0a2696f174dd08124c) was not adopted and the price stayed at $1.00.

**An issuer freeze stops the price.** After the issuer [froze a watched holder](https://stellar.expert/explorer/testnet/tx/f6ebf7ce8d206dc1ad8ed7eb384b4c36ae95c7098606bfde00c0431caac0fb62), the next [refresh halted the guard](https://stellar.expert/explorer/testnet/tx/5369414724ff0bcdee2625dc83b944b992c06a9a0bba10b4013c20f2c2a62f70), even though both feeds still said $1.00.

**Anyone can challenge the stored state.** A challenger locks a bond with a hidden claim, then reveals it. If the claim is that the guard is too lenient, the contract evaluates the guard itself and settles in the same transaction. In [our run](runs/live-mismatch-1797900500938.json) the feeds had gone stale, and the [reveal halted the guard](https://stellar.expert/explorer/testnet/tx/09c93e4d5890723b681e9886a18a36f8b6e44097fe2703c4546d5bc3fbfb166d) 15 seconds after the [bond](https://stellar.expert/explorer/testnet/tx/8d75862bbfa146611e16cc1a817fd36f6130cac1669046c6609a7c3aff27a527). Claims that need outside evidence, such as a thin market, pass if nobody disputes them within 300 seconds, as [this one did](https://stellar.expert/explorer/testnet/tx/4e25cde51ad4efb546441f252156784c85309db9fbd23f9cf65062d03f16c5e1). An arbiter decides a dispute, and in this demo that is our own admin account.

**Agents can pay for the signal.** An [API](x402/README.md) sells the guard's last stored report for $0.01 per request over x402, a protocol for paying per web request. Our agent account paid ours [twice](docs/evidence.md#x402-payments).

## Limits

- This is a testnet prototype. It has not been audited and holds no real funds.
- **The issuer's value helps only next to a market price.** If a pool reads only a published value of the asset, comparing finds nothing without a market price. Three of the seven mainnet pools [do so](docs/evidence.md#mainnet-price-sources).
- **The three-pool result holds inside the token's market hours**, weekdays 13:30 to 20:00 UTC. Outside them the guard without the issuer's value stops this price too, because it checks for price moves while the market is closed.
- **Everything in the demo is ours.** tUSTRY and the demo dollar tUSDC have no backing. The tUSTRY feeds and the issuer values are mocks, and our accounts are issuer, market maker, attacker, lender and challenger. [Full list](docs/evidence.md#what-is-mocked).
- **The live prices depend on one scheduled job.** Our [keeper](agent/README.md#scheduled-keeper) on GitHub Actions refreshes the deployed guard about every five minutes. GitHub can delay it, and it stops if GitHub Actions stops. The guard then keeps its last round, and the page says that nobody is refreshing it. The replays and "Try the attack" work without the keeper.
- **The thin-market check did not fire in the attack.** For tUSTRY the guard asks for only $1 of volume and 2 trades in 24 hours. This is a demo setting: the two trades of about $1 each that our agent makes to keep the demo market alive are enough to pass. The attacker's own trades count too, and [their $10.14](docs/evidence.md#three-pools) passed the limit alone. The $1,000 limit of our [watcher](agent/README.md#settings) answers another question. It looks only at the last five minutes, after a price move of more than 2.5%, and decides whether to file a challenge. A real token needs higher limits in the guard.
- **A challenge did not stop the lending attack.** In our [earlier run with two pools](docs/evidence.md#blend-pools) it was filed 25 seconds after the guard had halted and changed nothing. What a challenge can do is shown in [its own run](docs/evidence.md#contract-judged-challenge).
- One key still suffices in two roles: CETES has a single NAV publisher, and a single account reports the trading volume of tUSTRY.
- The pools come from [our own instance](scripts/README.md#why-our-own-blend-instance) of Blend's published code. A pool in Blend's own instance needs a deposit that our accounts cannot fund.
- The protection against a stolen NAV key needs publishers and feeds with sources of their own. Our agent does this for tUSTRY now, but did not in the replays up to 22 December. If they copy the guard's own accepted value instead, small false votes add up: in a [contract test](contracts/guard/src/test.rs) the price was up to 0.50% too high in `NORMAL` and 5.81% in `CAUTION` before the guard halted.
- During a halt, underwater loans against the asset [cannot be liquidated](scripts/README.md#what-our-accounts-did), so a bad position can get worse until the price returns.
- Caution has a cost too. In four of our six [other replays](docs/evidence.md#attack-replays) the unguarded side lost nothing, because the price stayed right while the guard made its users wait.
- A stolen admin key can change the limits after a 300-second delay unless the guardian cancels. See the [threat model](contracts/README.md#threat-model).

## Integrating it

The guard answers the calls of SEP-40, Stellar's common interface for price oracles, so a protocol that reads one can use the guard's address instead. An existing Blend pool cannot, because its [oracle address is fixed](docs/evidence.md#a-pools-oracle-address-is-fixed). A new pool names the guard when it is created. `lastprice(asset)` returns a price with 14 decimals and a timestamp. While the asset is halted, `lastprice` returns `None`, and so does `price` for any halted period. A protocol must treat `None` as "do not proceed".

SEP-40 has no field for the state. To tell `CAUTION` from `NORMAL`, call the guard's own `refresh`, which checks the inputs again and returns the full report. This is how [perp_lite](contracts/perp_lite/src/oracle.rs) reads it:

```rust
let report = client
    .try_refresh(&spec.asset)
    .ok()
    .and_then(Result::ok)
    .ok_or(Error::MissingPrice)?;
if report.state == State::Halt || (!closing && report.state == State::Caution) {
    return Err(Error::OraclePaused);
}
report.price
```

`lastprice` returns the last stored round. Somebody has to call `refresh` to keep it current, in this demo our [keeper](agent/README.md#scheduled-keeper), so check its timestamp. The [interface](contracts/README.md#interface) describes every call.

## Repository

| Folder | Contents |
| --- | --- |
| [contracts/](contracts/README.md) | Guard, challenge contract, three example consumers, price playground and mock feeds, in Rust |
| [agent/](agent/README.md) | Watcher that refreshes prices and files challenges, and the operator of the demo accounts |
| [scripts/](scripts/README.md) | Deployment, status, attack replays and the lending pools |
| [x402/](x402/README.md) | Paid signal API and client |
| [web/](web) | Dashboard |
| [runs/](runs) and [deployments/](deployments/testnet.json) | Run records and contract addresses |

Built for Stellar Hacks: Full Orbit. The first commit is from 2026-12-19. It was written with AI coding tools (Claude Opus 5.5 and 5.6, OpenAI Codex, OpenCode, DeepSeek V4.1 Flash) under human direction, and commit trailers name them. Licensed under [Apache-2.0](LICENSE).
