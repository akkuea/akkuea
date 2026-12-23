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

pub use interest::{InterestRateModel, InterestStorage, PRECISION, SECONDS_PER_YEAR};
pub use keys::{lending_bump, LendingKey, OracleAssetConfig, OraclePriceSnapshot};
pub use oracle::PriceOracle;
pub use pool::{LendingPool, PoolStorage};
pub use keys::{lending_bump, LendingKey, OraclePriceSnapshot};
pub use oracle::{PriceOracle, PricePurpose};
pub use pool::{LendingPool, PoolStorage, DEFAULT_MIN_POSITION_DEBT, MAX_POOL_COLLATERAL_ASSETS};
pub use positions::{BorrowPosition, DepositPosition, PositionStorage};
pub use valuation::{Rounding, Valuation};
