// Lending module for DeFi RWA
// This module provides storage structures and helpers for the lending pool functionality.
// This module is used to store the lending pool configuration, deposit positions, borrow positions, and interest rate model.

pub mod events;
mod interest;
mod keys;
mod oracle;
mod pool;
mod positions;
mod valuation;

pub use interest::{
    InterestRateModel, InterestStorage, MAX_BORROW_RATE, PRECISION, SECONDS_PER_YEAR,
};
pub use keys::{lending_bump, LendingKey, OraclePriceSnapshot};
pub use oracle::PriceOracle;
pub use pool::{
    validate_pool_risk_params, LendingPool, PoolStorage, DEFAULT_MIN_HEALTH_FACTOR,
    DEFAULT_MIN_POSITION_DEBT, MAX_COLLATERAL_ASSETS,
};
pub use positions::{BorrowPosition, DepositPosition, PositionStorage};
pub use valuation::{Rounding, Valuation};
