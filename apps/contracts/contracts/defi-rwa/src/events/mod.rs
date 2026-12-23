//! Events module for DeFi RWA contracts
//!
//! This module defines all events emitted by the contracts.
//! Events are indexed and can be queried by off-chain services.

mod emergency;
mod lending;
mod property;

pub use emergency::EmergencyEvents;
pub use lending::{
    LendingEvents, OracleAddressUpdated, OracleAssetConfigUpdated, OracleConfigUpdated,
};
pub use lending::{CollateralAdded, CollateralWithdrawn, LendingEvents, Repay};
pub use property::PropertyEvents;
