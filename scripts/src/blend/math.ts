// Blend v2 pool arithmetic, reproduced from
// blend-contracts-v2/pool/src/pool/{health_factor,reserve,submit}.rs.
// Rates have 12 decimals, factors 7, prices the oracle's own decimals.
const rate = 10n ** 12n;
const factor = 10n ** 7n;
const minHealth = 10_000_100n;

const mulFloor = (a: bigint, b: bigint, d: bigint) => a * b / d;
const mulCeil = (a: bigint, b: bigint, d: bigint) => (a * b + d - 1n) / d;

export type Reserve = {
  asset: string;
  config: { index: number; decimals: number; c_factor: number; l_factor: number; max_util: number };
  data: { b_rate: bigint; d_rate: bigint; b_supply: bigint; d_supply: bigint };
};
export type Positions = {
  collateral: Record<string, bigint>; liabilities: Record<string, bigint>; supply: Record<string, bigint>;
};
export type Priced = { reserve: Reserve; price: bigint };

export const underlyingB = (r: Reserve, tokens: bigint) => mulFloor(tokens, r.data.b_rate, rate);
export const underlyingD = (r: Reserve, tokens: bigint) => mulCeil(tokens, r.data.d_rate, rate);

// PositionData::calculate_from_positions
export function positionData(positions: Positions, reserves: Priced[]) {
  const data = { collateralRaw: 0n, collateralBase: 0n, liabilityRaw: 0n, liabilityBase: 0n };
  for (const { reserve, price } of reserves) {
    const { index, decimals, c_factor, l_factor } = reserve.config;
    const scalar = 10n ** BigInt(decimals);
    const b = positions.collateral[index] ?? 0n;
    const d = positions.liabilities[index] ?? 0n;
    if (b > 0n) {
      const assets = underlyingB(reserve, b);
      data.collateralRaw += mulFloor(price, assets, scalar);
      data.collateralBase += mulFloor(price, mulFloor(assets, BigInt(c_factor), factor), scalar);
    }
    if (d > 0n) {
      const assets = underlyingD(reserve, d);
      data.liabilityRaw += mulCeil(price, assets, scalar);
      data.liabilityBase += mulCeil(price, mulCeil(assets, factor, BigInt(l_factor)), scalar);
    }
  }
  return data;
}

// as_health_factor, with 7 decimals. Undefined without debt.
export function healthFactor({ collateralBase, liabilityBase }: ReturnType<typeof positionData>) {
  return liabilityBase ? collateralBase * factor / liabilityBase : undefined;
}

// submit refuses InvalidHf below 1.0000100.
export function healthy(data: ReturnType<typeof positionData>, oracleDecimals = 14) {
  if (!data.liabilityBase) return true;
  const scalar = 10n ** BigInt(oracleDecimals);
  return data.collateralBase * scalar / data.liabilityBase >= scalar * minHealth / factor;
}

// What the pool cannot recover by selling the collateral at the given prices.
export function badDebt({ collateralRaw, liabilityRaw }: ReturnType<typeof positionData>) {
  return liabilityRaw > collateralRaw ? liabilityRaw - collateralRaw : 0n;
}

// Largest new loan that leaves utilisation at or below max_util.
export function borrowable(r: Reserve) {
  const supplied = underlyingB(r, r.data.b_supply);
  const free = supplied * BigInt(r.config.max_util) / factor - underlyingD(r, r.data.d_supply);
  return free > 0n ? free : 0n;
}

// Collateral price above which a maximum loan is worth more than the honest collateral.
export function breakEven(honest: bigint, collateral: Reserve, debt: Reserve) {
  return honest * factor * factor / (BigInt(collateral.config.c_factor) * BigInt(debt.config.l_factor));
}

// calc_pool_backstop_threshold: at least 1 (7 decimals) lets a pool lend.
export function backstopThreshold({ blnd, usdc }: { blnd: bigint; usdc: bigint }) {
  return (blnd / factor) ** 4n * (usdc / factor) * factor / 10n ** 25n;
}
