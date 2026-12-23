# USTRY on Stellar mainnet, 1 December 2025 to 22 December 2026

Input of `npm --prefix scripts run replay` ([docs/replay.md](../../../docs/replay.md)). Every row is one update that a contract accepted between 2025-12-01 00:00 and 2026-12-22 21:00 UTC. No header, three columns: close time of the ledger, time of the round (both Unix seconds), price with 14 decimals.

| File | Rows | Contract | SHA-256 of the file |
| --- | --- | --- | --- |
| `market.csv.gz` | 111,276 | Reflector DEX, [`CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M`](https://stellar.expert/explorer/public/contract/CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M), in USDC | `50084f1acf1888f334876a98c59e2ad6da36bb5ac77716dcf4c482d02f9512c7` |
| `value.csv.gz` | 111,315 | Published value, [`CBWUSO5XZICR4FPKAQ4YDIYNZ2T26QMKUHWOSMPMWTXHFP3SJTAXGNCK`](https://stellar.expert/explorer/public/contract/CBWUSO5XZICR4FPKAQ4YDIYNZ2T26QMKUHWOSMPMWTXHFP3SJTAXGNCK), in US dollars | `3ef3ed630f2fbf72043efc58c547a535b282767c4756e089f073b4203615bdee` |

A market price of 0 (56 rows) is a round that Reflector wrote without a USTRY price.

## How they were read

On 22 and 23 December 2026 from the public Horizon server, `https://horizon.stellar.org`, which needs no key:

1. `/accounts/<account>/transactions?order=asc&limit=200`, page by page, for the account that sends the updates: `GC2M2UTZ57GSENZBTPMLPB6QSAL2USIPHMXSUCT2I3V24GYWF3EI6RFA` for the market, `GDH3FRHOOWXYXEASH43N2VOVFOPJSVJF3EQFSLBLJYFPHOUAF4N4AETH` for the value. Horizon lists only successful transactions.
2. In each transaction's `envelope_xdr`, the arguments of the contract's `set_price`: the prices and the round's time in milliseconds. USTRY has index 13 in the market's asset list and index 0 in the value's. Newer market rounds carry a bit mask of the assets that have a price.
