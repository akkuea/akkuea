use soroban_sdk::{contracterror, Address, Env};

use crate::access::roles::{Role, RoleKey, RoleStorage};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ContractError {
    NotAdmin = 1,
    NotPendingAdmin = 2,
    AlreadyInitialized = 3,
    Unauthorized = 4,
    ContractPaused = 5,
    ContractNotPaused = 6,
    BalanceOverflow = 7,
    InsufficientBalance = 8,
    InsufficientAllowance = 9,
    BorrowRateUtilizationMulOverflow = 10,
    BorrowRateBaseAddOverflow = 11,
    BorrowRateBaseSlope1AddOverflow = 12,
    BorrowRateExcessMulOverflow = 13,
    BorrowRateRateAtOptimalAddOverflow = 14,
    SupplyRateBorrowRateMulOverflow = 15,
    NewIndexMulOverflow = 16,
    PowPrecisionOverflow = 17,
    RecoveryAlreadyScheduled = 18,
    NoRecoveryScheduled = 19,
    TimelockNotExpired = 20,
    TimelockOverflow = 21,
    /// Oracle price age exceeds the configured max_age threshold
    StalePrice = 22,
    /// Oracle returned no price data for the requested asset
    PriceNotAvailable = 23,
    /// Oracle price is zero or negative
    InvalidPrice = 24,
    /// Normalized price is below the configured minimum floor
    PriceBelowFloor = 25,
    /// Oracle contract address has not been configured
    OracleNotConfigured = 26,
    /// Decimal normalization overflowed or underflowed
    PriceScalingOverflow = 27,
    /// Oracle price timestamp is too far in the future
    OraclePriceInFuture = 28,
    /// Buyer offered a payment token the listing does not accept
    PaymentTokenMismatch = 29,
    /// A borrow position cannot mix collateral assets
    CollateralAssetMismatch = 30,
    /// The requested reserve withdrawal exceeds withdrawable reserves
    InsufficientReserves = 31,
    InvestorNotApproved = 32,
    /// A liquidation would repay no debt or seize no collateral
    LiquidationAmountZero = 33,
    /// A collateral top-up or withdrawal amount must be positive
    InvalidAmount = 34,
    /// The caller has no borrow position in this pool
    PositionNotFound = 35,
    /// A withdrawal asks for more collateral than the position holds
    InsufficientCollateral = 36,
    /// The position would end above the collateral factor limit
    CollateralFactorExceeded = 37,
    /// The position would end below the minimum health factor `borrow` enforces
    HealthFactorTooLow = 38,
    /// The collateral asset is not on this pool's allowlist
    CollateralNotAllowed = 39,
    /// The pool's collateral allowlist has reached its maximum size
    CollateralAllowlistFull = 40,
    /// The requested lending pool does not exist
    PoolNotFound = 41,
    /// Oracle deviation configuration is out of the allowed range
    InvalidOracleDeviationConfig = 42,
    /// Oracle price history is missing, too short, or does not contain the latest record
    InsufficientPriceHistory = 43,
    /// Latest oracle price deviates too far from the recent price reference
    PriceDeviation = 44,
    /// The pool is deactivated and does not accept new deposits or borrows
    PoolInactive = 45,
    /// Normalized price is above the configured maximum ceiling
    PriceAboveCeiling = 46,
    /// Oracle guardrail configuration values are invalid
    InvalidOracleConfig = 47,
    /// Property has no on-chain listing metadata
    PropertyNotListed = 49,
    /// Property listing is not verified
    PropertyNotVerified = 50,
    /// Property listing is inactive (delisted)
    PropertyNotActive = 51,
    /// Requested shares exceed the remaining listed share inventory
    InsufficientSharesAvailable = 52,
    /// Pool risk parameter is out of bounds
    InvalidRiskParams = 53,
    /// Interest rate model parameter is out of bounds
    InvalidInterestModel = 54,
}

pub struct AdminControl;

impl AdminControl {
    pub fn initialize(env: &Env, admin: &Address) -> Result<(), ContractError> {
        if Self::is_initialized(env) {
            return Err(ContractError::AlreadyInitialized);
        }

        env.storage().instance().set(&RoleKey::Admin, admin);
        RoleStorage::grant_role(env, admin, &Role::Admin);
        Ok(())
    }

    pub fn is_initialized(env: &Env) -> bool {
        env.storage().instance().has(&RoleKey::Admin)
    }

    pub fn get_admin(env: &Env) -> Option<Address> {
        env.storage().instance().get(&RoleKey::Admin)
    }

    pub fn is_admin(env: &Env, address: &Address) -> bool {
        match Self::get_admin(env) {
            Some(admin) => admin == address.clone(),
            None => false,
        }
    }

    pub fn require_admin(env: &Env, caller: &Address) -> Result<(), ContractError> {
        if !Self::is_admin(env, caller) {
            return Err(ContractError::NotAdmin);
        }
        Ok(())
    }

    pub fn transfer_admin_start(
        env: &Env,
        caller: &Address,
        new_admin: &Address,
    ) -> Result<(), ContractError> {
        Self::require_admin(env, caller)?;
        env.storage()
            .instance()
            .set(&RoleKey::PendingAdmin, new_admin);
        Ok(())
    }

    pub fn transfer_admin_accept(env: &Env, new_admin: &Address) -> Result<(), ContractError> {
        let pending: Option<Address> = env.storage().instance().get(&RoleKey::PendingAdmin);

        match pending {
            Some(pending_admin) if pending_admin == new_admin.clone() => {
                if let Some(old_admin) = Self::get_admin(env) {
                    RoleStorage::revoke_role(env, &old_admin, &Role::Admin);
                }

                env.storage().instance().set(&RoleKey::Admin, new_admin);
                RoleStorage::grant_role(env, new_admin, &Role::Admin);
                env.storage().instance().remove(&RoleKey::PendingAdmin);
                Ok(())
            }
            _ => Err(ContractError::NotPendingAdmin),
        }
    }

    pub fn transfer_admin_cancel(env: &Env, caller: &Address) -> Result<(), ContractError> {
        Self::require_admin(env, caller)?;
        env.storage().instance().remove(&RoleKey::PendingAdmin);
        Ok(())
    }

    pub fn get_pending_admin(env: &Env) -> Option<Address> {
        env.storage().instance().get(&RoleKey::PendingAdmin)
    }
}

pub struct PauseControl;

impl PauseControl {
    pub fn is_paused(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&RoleKey::Paused)
            .unwrap_or(false)
    }

    pub fn can_pause(env: &Env, address: &Address) -> bool {
        let is_admin = AdminControl::is_admin(env, address);
        let is_pauser = RoleStorage::has_role(env, address, &Role::Pauser);
        let is_emergency_guard = RoleStorage::has_role(env, address, &Role::EmergencyGuard);

        is_admin || is_pauser || is_emergency_guard
    }

    pub fn require_can_pause(env: &Env, address: &Address) -> Result<(), ContractError> {
        if !Self::can_pause(env, address) {
            return Err(ContractError::Unauthorized);
        }
        Ok(())
    }

    pub fn pause(env: &Env, caller: &Address) -> Result<(), ContractError> {
        Self::require_can_pause(env, caller)?;
        env.storage().instance().set(&RoleKey::Paused, &true);
        Ok(())
    }

    pub fn unpause(env: &Env, caller: &Address) -> Result<(), ContractError> {
        Self::require_can_pause(env, caller)?;
        env.storage().instance().remove(&RoleKey::Paused);
        Ok(())
    }

    pub fn require_paused(env: &Env) -> Result<(), ContractError> {
        if !Self::is_paused(env) {
            return Err(ContractError::ContractNotPaused);
        }
        Ok(())
    }

    pub fn require_not_paused(env: &Env) -> Result<(), ContractError> {
        if Self::is_paused(env) {
            return Err(ContractError::ContractPaused);
        }
        Ok(())
    }
}
