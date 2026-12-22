import { token } from "../deploy/plan.js";

// Both pools get exactly these values. Only the oracle address differs.
export const poolSettings = { name: "RWA guard demo", bstop_rate: 1_000_000, max_positions: 4, min_collateral: 0n };
const reserve = {
  decimals: 7, c_factor: 9_000_000, l_factor: 9_000_000, util: 8_000_000, max_util: 9_500_000,
  r_base: 50_000, r_one: 500_000, r_two: 1_000_000, r_three: 10_000_000, reactivity: 20,
  supply_cap: 1_000_000_000n * token, enabled: true, index: 0,
};
// tUSTRY first, so Blend prices the collateral before the loan.
export const reserveSettings = { collateral: reserve, borrowable: reserve };

export const backstop = {
  // Comet's 80/20 BLND/USDC weights and 0.3% fee, as in the published LP token.
  weights: [8_000_000n, 2_000_000n], fee: 30_000n,
  balances: [1_000_000n * token, 25_000n * token],
  lpPerPool: 50n * token,
};

export const lenderDeposit = 100n * token;
export const attackCollateral = 1n * token;
export const honestCollateral = 1n * token;
export const honestLoan = 5n * token;
export const probeLoan = token;
// The attacker accounts trade 0.1 tUSTRY with each other at 10 tUSDC. NAV stays USD 1.00.
export const ownTrade = { price: { n: 10, d: 1 }, tUSTRY: token / 10n, tUSDC: token };

export const steps = {
  setup: [
    "Check the code hashes of Blend's published testnet contracts",
    "Fund blendAdmin, blendLender, both attacker accounts and blendBorrower with Friendbot",
    "Issue mock tBLND and tBUSD, create an 80/20 Comet LP with Blend's Comet factory",
    "Deploy Blend's pool factory and backstop from the published Wasm hashes",
    "Deploy a guarded and a naive pool with the factory (tUSTRY collateral, CETES loans)",
    "Back each pool above Blend's threshold and set it Active",
    "Buy CETES with testnet XLM and supply 100 to each pool",
  ],
  attack: [
    "Refresh feeds, NAV, snapshot and guard. Copy the guard's CETES price into the naive feed",
    "Attacker buys every resting tUSTRY ask at its posted price. From here the maker's quotes stay as they are",
    "Attacker supplies 1 tUSTRY of these to each pool",
    "Wait until the purchase has left the reporter's 300 s window. Show that the attack loan is refused at the honest price",
    "Attacker offers 0.1 tUSTRY at 10 tUSDC. A second attacker account buys it",
    "Reporter agent writes the trade price, refreshes the guard and files a challenge",
    "Borrow up to max_util from both pools",
    "Recovery starts. The maker posts the bought asks again",
    "Settle the challenge, restore feeds and the guard",
    "Borrow honestly from the guarded pool and record positions, losses and hashes",
  ],
};
