# Guard signals over x402

A local Express server sells one report or evidence file per payment on Stellar testnet. The agent prefers to pay in the treasury token priced by the guard. An in-process x402 facilitator verifies the payment, sponsors the network fee and settles the transfer to the distributor before the server releases the result.

## Run from the repository root

Use Node.js 22.12 or newer and npm. TypeScript runs directly through tsx. Use a matching testnet bootstrap and contract deployment from [scripts](../scripts/README.md). To create your own on a fresh checkout, run these commands once. They submit testnet transactions and replace the published IDs in `deployments/testnet.json` ([details](../docs/run-it-yourself.md)).

```sh
npm --prefix scripts ci
npm --prefix scripts run bootstrap -- --replace-deployment
npm --prefix scripts run deploy
```

The API reads `contracts.guard` (also accepts `guard`), `assets.tUSTRY.sacId`, `assets.tUSDC.sacId` and `publicKeys.distributor` from `deployments/testnet.json`. Bootstrap supplies the agent's token balances and both distributor trustlines. Keep the matching local `.keys/testnet.json` private. On first start, the server adds the facilitator key to that file and uses Friendbot to fund its account if absent.

```sh
npm --prefix x402 ci
npm --prefix x402 start
```

From a second terminal, inspect health and the unpaid challenge, then make one paid testnet call. The client prints the asset paid, transaction hash and signal. Pass `-- XLM` or `-- CETES` after `client` to request another signal.

```sh
curl -i http://127.0.0.1:4020/v1/health
curl -i http://127.0.0.1:4020/v1/signal/tUSTRY
npm --prefix x402 run client
```

## What a call buys

| GET | Default price | Result |
| --- | --- | --- |
| `/v1/health` | Free | Process health |
| `/v1/signal/:asset` | $0.01 | The guard's last stored report, not a live evaluation, and recent round states for tUSTRY, XLM or configured CETES. If tUSTRY status is unavailable, its signal uses the live evaluation. |
| `/v1/evidence/:hash` | $0.05 | Watcher JSON from `agent/evidence/<64 lowercase hex characters>.json`. Missing files return 404 without payment. |

The server simulates `status`, `evaluate` and `round_at` without updating the guard. A signal includes the state, decoded reasons, price, NAV in USD, median, fresh and total source counts and `timestamp`, the Unix start of the 300-second round in which the report was stored. If nobody has refreshed the guard since, the live state can be stricter than the report. Compare `timestamp` with the current time before relying on it. Prices use integer strings with 14 decimals. Missing NAV and median are null. History covers the latest round's 300-second bucket and the previous two buckets, newest first, skipping empty buckets.

Set `SIGNAL_USD` and `EVIDENCE_USD` before starting the server to change the prices. Both accept positive USD decimals with up to seven fractional digits. Evidence must cost more than a signal.

The HTTP 402 response carries the x402 v2 offer in `PAYMENT-REQUIRED`. tUSDC costs the USD price times 10⁷ in atomic units. Each request, including a retry with `PAYMENT-SIGNATURE`, simulates both `status(tUSTRY)` and `evaluate(tUSTRY)`. The server offers and accepts tUSTRY only when both return NORMAL and the live price is positive. Both guard price feeds must be fresh (maximum age 900 seconds). The [watcher loop](../agent/README.md#install-and-run) keeps them fresh. If either read fails, only tUSDC remains available. The server must still load the purchased content before settling.

For tUSTRY the server divides the atomic amount by the live USD reference price and rounds up. Both routes share the first eligible price in each UTC minute. A failed read, CAUTION, HALT or an unusable live price clears the cached price immediately. A new price can require a fresh offer.

The server identifies a transfer by its asset contract, payer address and Soroban authorization nonce. Reusing that authorization in a new transaction envelope returns HTTP 402 before verification. The server remembers each payment in memory during processing and for the payment timeout afterwards. The agent allows up to one token per call for either deployed SAC and pays only the distributor. Successful settlement returns the receipt in `PAYMENT-RESPONSE`.

## Testnet verification and demo limits

```sh
npm --prefix x402 run simulate
npm --prefix x402 test
npm --prefix x402 run typecheck
```

The simulation command uses only public deployment data. At Stellar testnet ledger 6335187, each deployed SAC (tUSTRY and tUSDC) produced exactly one contract event for a simulated transfer of 100000 atomic units from agent to distributor. The emitting contract matched the SAC, the first three topics were transfer, agent and distributor, and the data was a bare i128 equal to 100000. Both passed the event check used by the Stellar exact scheme. The probe signed and submitted nothing. It checks the event format only. The offline tests exercise the HTTP exchange in memory with simulated guard responses and stubbed signing and settlement.

Both classic assets are demo tokens with no redemption value. The tUSTRY market feeds and NAV are demo inputs. The running API reads the deployed guard and local watcher evidence, and paid calls settle on testnet. In production, revenue would fund the challenge reward pool. This demo leaves it with the distributor.

## Next step

MPP session mode could support frequent polling. An agent would fund a payment channel once and sign cumulative off-chain commitments for subsequent reports. The server could settle the channel later, reducing the number of on-chain transfers. This version uses x402 exact for every paid call.
