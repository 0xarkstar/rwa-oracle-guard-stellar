//! The largest loan a Blend v2 pool allows, by its own rules and rounding
//! (blend-contracts-v2, pool/src/pool/health_factor.rs, reserve.rs and submit.rs).
use crate::wire::Reserve;
use crate::SCALE;

/// Rates have 12 decimals, factors 7.
const RATE: i128 = 1_000_000_000_000;
const FACTOR: i128 = 10_000_000;
/// `submit` refuses a health factor below 1.0000100.
const MIN_HEALTH: i128 = 10_000_100;

/// One user's collateral in one pool and that pool's loan asset, which is worth USD 1.
pub(crate) struct Book {
    pub collateral: Reserve,
    pub debt: Reserve,
    /// The user's collateral in the pool's own shares.
    pub shares: i128,
}

impl Book {
    pub fn collateral_amount(&self) -> i128 {
        self.shares * self.collateral.data.b_rate / RATE
    }

    /// What the pool charges to clear a debt given in its own shares.
    pub fn owed(&self, shares: i128) -> i128 {
        (shares * self.debt.data.d_rate + RATE - 1) / RATE
    }

    fn debt_shares(&self, owed: i128) -> i128 {
        owed * RATE / self.debt.data.d_rate
    }

    // The largest loan that the pool books as at most this many shares.
    fn amount(&self, shares: i128) -> i128 {
        shares.max(0) * self.debt.data.d_rate / RATE
    }

    /// The largest loan with a sufficient health factor while the collateral costs `price`.
    pub fn healthy(&self, price: i128) -> i128 {
        let counted =
            self.collateral_amount() * i128::from(self.collateral.config.c_factor) / FACTOR;
        let value = price * counted / self.collateral.scalar;
        let liability = value * SCALE / (SCALE * MIN_HEALTH / FACTOR);
        let effective = liability * self.debt.scalar / SCALE;
        self.amount(self.debt_shares(effective * i128::from(self.debt.config.l_factor) / FACTOR))
    }

    /// The largest loan that leaves utilisation at or below the pool's limit.
    pub fn available(&self) -> i128 {
        let data = &self.debt.data;
        let supplied = data.b_supply * data.b_rate / RATE;
        let most = supplied * i128::from(self.debt.config.max_util) / FACTOR;
        self.amount(self.debt_shares(most) - data.d_supply)
    }
}
