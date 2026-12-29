use soroban_sdk::{contracttype, Address, String};

/// Retired oracle price snapshot: normalized price + feed timestamp.
///
/// The contract no longer writes [`LendingKey::LastOraclePrice`] entries.
/// The type and key variant remain so existing storage encodings do not change.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct OraclePriceSnapshot {
    /// Price normalized to 18-decimal precision
    pub price: i128,
    /// Timestamp reported by the SEP-40 oracle feed
    pub timestamp: u64,
}

/// Per-asset oracle guardrail configuration.
///
/// When set under [`LendingKey::OracleAssetConfig`], these values override the
/// global oracle max age and price bounds for that asset.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct OracleAssetConfig {
    /// Maximum acceptable price age in seconds. `0` means use the global max age
    pub max_age: u64,
    /// Minimum acceptable normalized price (floor). `0` disables the floor
    pub min_price: i128,
    /// Maximum acceptable normalized price (ceiling). `0` disables the ceiling
    pub max_price: i128,
}

/// Storage key types for the lending module
#[derive(Clone)]
#[contracttype]
pub enum LendingKey {
    /// Lending pool configuration
    /// Storage: Persistent
    Pool(String),

    /// List of all pool IDs
    /// Storage: Persistent
    PoolList,

    /// Total number of pools
    /// Storage: Instance
    PoolCount,

    /// Deposit position for user in pool
    /// Storage: Persistent
    DepositPosition(Address, String),

    /// Borrow position for user in pool
    /// Storage: Persistent
    BorrowPosition(Address, String),

    /// User's deposit positions list
    /// Storage: Persistent
    UserDeposits(Address),

    /// User's borrow positions list
    /// Storage: Persistent
    UserBorrows(Address),

    /// Pool's total deposits
    /// Storage: Persistent
    PoolTotalDeposits(String),

    /// Pool's total borrows
    /// Storage: Persistent
    PoolTotalBorrows(String),

    /// Pool's accumulated interest index
    /// Storage: Persistent
    PoolInterestIndex(String),

    /// Last accrual timestamp
    /// Storage: Persistent
    PoolLastAccrual(String),

    /// Reserve balance for pool
    /// Storage: Persistent
    PoolReserves(String),

    /// Interest rate model parameters
    /// Storage: Instance
    InterestRateModel(String),

    /// Global lending configuration
    /// Storage: Instance
    LendingConfig,

    /// Pool pause status
    /// Storage: Instance
    PoolPaused(String),

    /// Contract administrator address
    /// Storage: Instance
    Admin,

    /// Oracle Address
    /// Storage: Instance
    OracleAddress,

    /// Maximum age (in seconds) before a price is considered stale
    /// Storage: Instance
    OracleMaxAge,

    /// Minimum acceptable normalized price (floor)
    /// Storage: Instance
    OracleMinPrice,

    /// Maximum allowed deviation from the reference price, in basis points (0 = disabled)
    /// Storage: Instance
    OracleMaxDeviationBps,

    /// Number of earlier fresh records used to build the reference price
    /// Storage: Instance
    OracleDeviationRecords,

    /// Last validated oracle price snapshot (price + timestamp) for an asset
    /// Retired: no longer written. Kept so existing key encodings do not change.
    /// Storage: Persistent
    LastOraclePrice(Address),

    /// Pool's accumulated depositor supply index
    /// Storage: Persistent
    PoolSupplyIndex(String),

    /// Decimals of a pool's asset token
    /// Storage: Persistent
    PoolAssetDecimals(String),

    /// Cached decimals of a collateral token
    /// Storage: Persistent
    AssetDecimals(Address),

    /// Debt below which a liquidation may close the whole position
    /// Storage: Persistent
    PoolMinPositionDebt(String),

    /// Per-pool list of allowed collateral asset addresses
    /// Storage: Persistent
    PoolCollateralAllowlist(String),

    /// Per-asset oracle guardrail configuration
    /// Storage: Persistent
    OracleAssetConfig(Address),
}

/// TTL bump amounts for lending storage
pub mod lending_bump {
    pub const INSTANCE_BUMP: u32 = 518400; // ~60 days
    pub const PERSISTENT_BUMP: u32 = 2592000; // ~300 days
}
