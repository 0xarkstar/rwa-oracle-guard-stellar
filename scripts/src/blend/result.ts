import { badDebt, healthFactor, positionData, underlyingB, type Positions, type Reserve } from "./math.js";
import { decimal, token } from "../deploy/plan.js";
import type { Side } from "./chain.js";

export type Wallet = { tUSTRY: bigint; tUSDC: bigint; CETES: bigint };
export type Pool = {
  attacker: Positions; lender: Positions; reserves: { tUSTRY: Reserve; CETES: Reserve };
  held: { tUSTRY: bigint; CETES: bigint };
};

const signed = (value: bigint, unit: bigint) => (value < 0n ? "-" : "") + decimal(value < 0n ? -value : value, unit);

type Prices = { tUSTRY: bigint; CETES: bigint };

// Everything valued at the prices the restored guard reports. tUSDC counts as USD 1.
export function outcome<S extends string = Side>({ prices, states, walletBefore, walletAfter }: {
  prices: Prices; states: Record<S, Pool>; walletBefore: Wallet; walletAfter: Wallet;
}) {
  const pool = ({ attacker, lender, reserves, held }: Pool) => {
    const data = positionData(attacker, [
      { reserve: reserves.tUSTRY, price: prices.tUSTRY }, { reserve: reserves.CETES, price: prices.CETES },
    ]);
    const loss = badDebt(data);
    const health = healthFactor(data);
    return {
      attackerDebtUsd: decimal(data.liabilityRaw), attackerCollateralUsd: decimal(data.collateralRaw),
      attackerHealthFactor: health === undefined ? null : decimal(health, token),
      lenderClaimCETES: decimal(underlyingB(reserves.CETES, lender.supply[reserves.CETES.config.index] ?? 0n), token),
      cetesLeftInPool: decimal(held.CETES, token),
      lenderLossUsd: decimal(loss), lenderLossCETES: decimal(loss * token / prices.CETES, token),
    };
  };
  const change = {
    tUSTRY: walletAfter.tUSTRY - walletBefore.tUSTRY, tUSDC: walletAfter.tUSDC - walletBefore.tUSDC,
    CETES: walletAfter.CETES - walletBefore.CETES,
  };
  const net = (change.tUSTRY * prices.tUSTRY + change.CETES * prices.CETES) / token + change.tUSDC * 10n ** 7n;
  return {
    prices: { tUSTRY: decimal(prices.tUSTRY), CETES: decimal(prices.CETES) },
    attacker: {
      tUSTRY: signed(change.tUSTRY, token), tUSDC: signed(change.tUSDC, token), CETES: signed(change.CETES, token),
      netUsd: signed(net, 10n ** 14n),
    },
    ...Object.fromEntries(Object.entries<Pool>(states).map(([name, state]) => [name, pool(state)])) as Record<S, ReturnType<typeof pool>>,
    note: "lenderLoss is the attacker's debt above the honest value of the collateral, before any backstop auction. " +
      "The attacker's change includes the pump purchase but not XLM fees.",
  };
}
