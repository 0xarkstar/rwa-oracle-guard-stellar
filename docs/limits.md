# All known limits

The limits are in four places:

- The [README](../README.md#limits) has four that can cost a lender or a borrower money.
- The list below has the other limits of the lending pools.
- The [contract documentation](../contracts/README.md#lending-at-the-lower-price) explains the first three of those and the first three below, and lists rarer cases.
- The [evidence](evidence.md#limits-of-the-parts) has the limits of the other parts and the earlier runs, such as stolen keys and thin markets.

## Other limits of the lending pools

- **One market feed is weaker than two independent ones** in three cases. A false low price that stands through the wait liquidates borrowers. A false high price that stands for 50 minutes after a fall gets a loan above the worth of the collateral, and a longer wait does not help. Whoever steals the key of the price copy controls the market side. With two copies of one feed, as in the demo, all three hold as well.
- **A false low published value can liquidate a borrower too**, even if the market never moves. Up to about 0.2% a day counts at once. A larger step stops new loans at once and counts if it stays for two hours. Two independent publishers who must agree make this harder. The demo has one.
- **Liquidations can be held up** by a borrower who lifts one feed for a moment every 50 minutes, or by a fall that is too fast. In our tests, with the two-hour wait, a fall of 10.2% of the starting price an hour or more was not liquidated before it ended, however low. With a wait of 12 hours that was so from 5% an hour, and from between 2.2% and 2.3% the liquidation came too late to cover the loan ([table](../contracts/README.md#lending-at-the-lower-price)).
- **Loans can be blocked at almost no cost.** After one odd low price, moving one feed by 1.1% every 50 minutes is enough.
- **Strangers can make some feeds look dead.** This [affects](../contracts/README.md#assetconfig) RedStone and Reflector when a guard reads them directly. If all sources of a token are such feeds, any stranger can stop its price again and again. If not, the guard goes on with fewer sources.
- **Reflector's feed can be empty.** It gives no price when its newest round has none for the token. A real pool needs a copy that keeps the last price for a limited time. That copy is only as good as its writer.
- **We do not know who runs the published value.** The mainnet contract follows the public price of the issuer, Etherfuse, but Etherfuse [does not list it](evidence.md#mainnet-price-sources).
- **One job and one key keep the demo alive.** A scheduled job on GitHub copies both prices to testnet with one key. Once the market copy is 30 minutes old, the comparing pool stops lending. If the key is stolen, both prices can be false.
- **USDC is not the dollar.** The market price is in USDC and the published value in dollars. If USDC loses its peg, the two differ although the token is fine.
