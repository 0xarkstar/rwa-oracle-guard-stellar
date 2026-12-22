# RWA Oracle Guard

A price guard for tokenised real-world assets on Stellar. It is for lending pools that take such tokens as collateral, and for markets that settle on their price. It sits between the price feeds and the protocol. When the market price strays too far from the asset's published value (its NAV), or the issuer freezes the token, the guard stops returning a price. A protocol that reads it then refuses to lend or settle until the price recovers.

This has happened on Stellar. In February 2026 an attacker in a thin market [pushed the USTRY treasury token from about $1.06 to about $107](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain), and a lending pool that trusted that price lost more than $10 million.

## What happened on testnet

The examples use tUSTRY, our demo treasury token with a NAV of $1.00, and CETES, a tokenised Mexican treasury bill from a testnet sandbox.

<!-- blend-result:start -->
On 2026-12-22 we staged a similar attack on two [Blend](https://docs.blend.capital/) lending pools with the same settings and deposits. One reads the raw market price, the other reads the guard. The loans are in CETES.

| Step | Pool on the raw price | Pool on the guard |
| --- | --- | --- |
| The lender deposits 100 CETES | [deposited](https://stellar.expert/explorer/testnet/tx/c4c123d40c39918c0578454d0645a39b675be595626195dd7d12f89f3c12683f) | [deposited](https://stellar.expert/explorer/testnet/tx/6c9e4bf6246f81c0212dd76cc7dfa6338bb21b887465cc45cd53f9487375cc6b) |
| The attacker [buys every tUSTRY on offer](https://stellar.expert/explorer/testnet/tx/4d0a6d1c3a3bbe1a12d9f4fc52678bc78842411761e07c6f804e77c42da23c40) for 9.14 tUSDC and posts 1 as collateral | [posted](https://stellar.expert/explorer/testnet/tx/c5c45188dd43def280fa85e42bb36388a100476797749c5b2262a523804c708b) | [posted](https://stellar.expert/explorer/testnet/tx/4287eac24b8e80ea36dd397090540da9c7ceaacec79ec12661092957673cdf30) |
| Five minutes later the attacker [offers 0.1 tUSTRY at 10 tUSDC](https://stellar.expert/explorer/testnet/tx/b6fb81d3dd91d3324cc696e505f4733d4a5db06145c398f6dc658a323ed4c945) each, and its second account [buys it](https://stellar.expert/explorer/testnet/tx/4e7856626b24db8ebeb2eb9ee04d57476f8558a98322a3d0fb479f7c93e25db4) | our agent [writes 10 to the mock feed](https://stellar.expert/explorer/testnet/tx/88c532347bf0ba8687a7211fb34c5b1eb8a2dba89f30bcdfb54424e302487fe2) that this pool reads | the guard [halts](https://stellar.expert/explorer/testnet/tx/16b6035abe7b48eb1260aeef262bbf558f7b6bb601cd24b453e5b14dd59da5ff) |
| The attacker asks for a loan of 95 CETES | [**paid out**, 5 of 100 CETES left](https://stellar.expert/explorer/testnet/tx/d7052f28ddad85f0cfd009ef5a29e9fb935d7af43c3cefa6942547e3b2fc7466) | [**failed on chain**, 100 of 100 CETES left](https://stellar.expert/explorer/testnet/tx/0fde1656c26639f59ee0d02412c06feeab1da7edc8c9829e0d6067206ffbe754) |
| The price recovers and another account borrows 5 CETES | not tried | [paid out](https://stellar.expert/explorer/testnet/tx/874b86ac1c6ce292ac29f91d28734ef26bcd7e6ff9cf984d6a54436190f501aa) |

The attacker needed 10.14 tUSDC and gained about $4.56 before fees. The lender in the raw-price pool was left $4.70 short.

Every account here is ours. The attacker bought our market maker's standing offers, and from then until the refused loan only the attacker's two accounts placed orders. Our market maker posted no new offers for almost seven minutes, and an active one makes this attack harder. Our issuer had [given the two accounts](https://stellar.expert/explorer/testnet/tx/1253b218c888350b326281c62532334d315035b81e6b9c272cf5a1c2de46a002) 20 tUSDC and 10 tUSTRY four minutes before the first purchase. The balances are in the [run record](runs/blend-pool-1797904887227.json), and [what our accounts did](scripts/README.md#what-our-accounts-did) has the details. In an [earlier run](runs/blend-pool-1797901026603.json) the market maker had helped to move the price.
<!-- blend-result:end -->

## Run it

You need Node.js 22.12 or newer. These commands need no key and send no transaction.

```sh
npm run demo
```

This builds the dashboard and prints a local address to open. It replays a recorded attack and shows the guard's current state on testnet.

<!-- Live dashboard and demo video links go here. -->

To read the same state in the terminal, then run the tests:

```sh
npm --prefix scripts ci && npm --prefix scripts run status
npm --prefix scripts test
npm --prefix agent ci && npm --prefix agent test
npm --prefix x402 ci && npm --prefix x402 test
npm --prefix web ci && npm --prefix web test
cargo test --manifest-path contracts/Cargo.toml
```

The last line needs Rust through rustup. Once the packages are installed, the tests need no network. [docs/evidence.md](docs/evidence.md) has the test counts, the contract addresses and the transactions of the latest runs, and says which transactions it [leaves out](docs/evidence.md#not-listed). To deploy your own copy and repeat the attacks, follow [docs/run-it-yourself.md](docs/run-it-yourself.md).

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
- Is the market price close to the NAV, and is the NAV recent?
- Did the NAV move more than its expected daily growth plus a tolerance?
- Were there enough trades in the last 24 hours to trust the market price?
- Did the price move while the asset's market was closed?
- Has the issuer frozen the token or stopped redemptions?

For tUSTRY, a market price more than 0.5% from the NAV gives `CAUTION` and more than 3% gives `HALT`. These and the other limits are set per asset in [guardConfig.ts](scripts/src/deploy/guardConfig.ts). The [contract documentation](contracts/README.md#reason-bits) lists every reason the guard can report.

| State | Price returned | Perpetuals | Options and prediction markets | Blend pool |
| --- | --- | --- | --- | --- |
| `NORMAL` | median of the feeds | everything works | settle | lends |
| `CAUTION` | median held near the NAV, or the last normal price | closing only, no opening or liquidation | wait for a normal price | lends at the returned price |
| `HALT` | none | paused | wait for a normal price | refuses loans against the asset |

Options and prediction markets stop waiting at a deadline and refund. The three example consumers are in [contracts/](contracts/README.md#binary-prediction-markets). Blend's code is unmodified and cannot see the state, only the price.

## What is different here

**One stolen NAV key is not enough.** The two tUSTRY publishers must agree within 0.1% before a NAV is accepted. In our [test with one stolen key](runs/stolen-nav-key-1797721697333.json) a [vote 5% too high](https://stellar.expert/explorer/testnet/tx/ebfb32256a6d86e0b52c59990c68c0ed23fab8fae1edbc0a2696f174dd08124c) was not adopted, the guard went to `CAUTION`, and the price stayed at 1.00. Inside the 0.1% band, one key can shift the NAV by at most 0.05%, as long as the other publisher and the feeds have sources of their own ([Limits](#limits)).

**An issuer freeze stops the price.** When the issuer [froze a watched holder](https://stellar.expert/explorer/testnet/tx/f6ebf7ce8d206dc1ad8ed7eb384b4c36ae95c7098606bfde00c0431caac0fb62), the next [refresh halted the guard](https://stellar.expert/explorer/testnet/tx/5369414724ff0bcdee2625dc83b944b992c06a9a0bba10b4013c20f2c2a62f70), even though both feeds still said 1.00.

**The contract itself can judge a challenge.** Anyone can post a bond and claim that the stored price state is too lenient. This takes two steps, so that nobody can copy a claim: a commit locks the bond and a hidden claim, and a reveal shows it. The challenge contract then evaluates the guard itself and settles in the same transaction as the reveal. In [our run](runs/live-mismatch-1797900500938.json) the feeds had gone stale: the [commit](https://stellar.expert/explorer/testnet/tx/8d75862bbfa146611e16cc1a817fd36f6130cac1669046c6609a7c3aff27a527) and the [reveal that halted the guard](https://stellar.expert/explorer/testnet/tx/09c93e4d5890723b681e9886a18a36f8b6e44097fe2703c4546d5bc3fbfb166d) are 15 seconds apart.

Claims that need outside evidence, such as a thin market, work differently. They pass if nobody disputes them within 300 seconds, as [this one did](https://stellar.expert/explorer/testnet/tx/4e25cde51ad4efb546441f252156784c85309db9fbd23f9cf65062d03f16c5e1). A disputed claim goes to an arbiter, and in this demo the arbiter is our own admin account.

**Agents can pay for the signal.** An [API using x402](x402/README.md), a protocol for paying per web request, sells the guard's last stored report for $0.01 in tUSDC, or in tUSTRY while the guard rates tUSTRY `NORMAL`. The stored report can be older than the live state, and its `timestamp` field shows its age. Our agent account paid ours twice, [0.01 tUSTRY](https://stellar.expert/explorer/testnet/tx/e8cd8f3b9e16a2600fd9868bd4289b479d85e107c3c187e2ebdd7d57357ab29c) and [0.0099976 tUSTRY](https://stellar.expert/explorer/testnet/tx/eb8f49f17bc950a6fc568ad6c63f0cc881967d7e57abc5cf82d91ba9a8ca7328), on 2026-12-19 while an earlier deployment of the guard was in use.

## Limits

- This is a testnet prototype. It has not been audited and holds no real funds.
- tUSTRY and tUSDC are our own demo tokens with no backing. Our accounts play every side: issuer, publishers, market maker, attacker, lender and challenger.
- Both tUSTRY price feeds are mocks that anyone can write to. Our agent copies the testnet DEX price into one and a fixed NAV of $1.00 plus 0.05% into the other. The tUSTRY and CETES NAVs are also mocks. CETES and XLM prices come from RedStone and Reflector on testnet. [Full list](docs/evidence.md#what-is-mocked).
- CETES has a single NAV publisher and tUSTRY a single market attester, the account that reports trading volume, so the protection against one stolen key does not cover those two roles.
- The pools run Blend's published code, but from [our own factory and backstop](scripts/README.md#why-our-own-blend-instance), the reserve that covers bad debt first. Activating a pool in Blend's own instance takes a backstop deposit that our accounts cannot fund.
- The protection against a stolen NAV key needs publishers and feeds with sources of their own. Our agent does this for tUSTRY now, but it did not yet in the recorded testnet runs. If they copy the NAV the guard accepted instead, small false votes add up: in a [contract test](contracts/guard/src/test.rs) with the two deployed feeds the served price was up to 0.50% too high in `NORMAL` and 5.81% in `CAUTION` before the guard halted.
- During a halt, underwater loans against the asset [cannot be liquidated](scripts/README.md#what-our-accounts-did), so a bad position can get worse until the price returns.
- Caution has a cost too. In four of our six [other replays](docs/evidence.md#attack-replays) the unguarded side lost nothing, because the price stayed right while the guard made its users wait.
- A stolen admin key can change the limits after a 300-second delay unless the guardian cancels. See the [threat model](contracts/README.md#threat-model).

## Integrating it

The guard answers the calls of SEP-40, Stellar's common interface for price oracles, so a protocol that already reads a SEP-40 oracle can point at the guard's address. `lastprice(asset)` returns a price with 14 decimals and a timestamp. While the asset is halted, `lastprice` returns `None`, and so does `price` for any halted period. A protocol must treat `None` as "do not proceed".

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

`lastprice` returns the last stored round. Somebody has to call `refresh` to keep it current, so check its timestamp. The [interface](contracts/README.md#interface) describes every call.

## Repository

| Folder | Contents |
| --- | --- |
| [contracts/](contracts/README.md) | Guard, challenge contract, three example consumers and mock feeds, in Rust |
| [agent/](agent/README.md) | Watcher that refreshes prices and files challenges, and the operator of the demo accounts |
| [scripts/](scripts/README.md) | Deployment, status, attack replays and the Blend pools |
| [x402/](x402/README.md) | Paid signal API and client |
| [web/](web) | Dashboard |
| [runs/](runs) and [deployments/](deployments/testnet.json) | Run records and contract addresses |

Built for Stellar Hacks: Full Orbit. The first commit is from 2026-12-19. It was written with AI coding tools (Claude Opus 5.5 and 5.6, OpenAI Codex, OpenCode, DeepSeek V4.1 Flash) under human direction, and commit trailers name them. Licensed under [Apache-2.0](LICENSE).
