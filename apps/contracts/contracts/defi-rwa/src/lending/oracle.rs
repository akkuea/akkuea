use crate::oracle_types::{Asset, PriceData, PriceFeedClient};
use soroban_sdk::{panic_with_error, Address, Env};

use crate::access::ContractError;

use super::keys::{LendingKey, OracleAssetConfig};

/// Default maximum age for price data (1 hour in seconds).
const DEFAULT_MAX_AGE: u64 = 3600;

/// Maximum acceptable time in the future for a price timestamp.
/// Allows for small clock drift between nodes.
const MAX_FUTURE_TIME: u64 = 5; // 5 seconds

/// Oracle price consumer with production-grade guardrails.
///
/// Every price-sensitive code path in the contract MUST go through
/// [`try_get_price`] (or the panic wrappers [`get_price`] / [`get_guarded_price`])
/// so that staleness, validity, floor, and ceiling checks are applied uniformly.
///
/// Each asset may have its own [`OracleAssetConfig`] under
/// [`LendingKey::OracleAssetConfig`]. When absent, the global max age and
/// minimum price apply and no ceiling is enforced.
pub struct PriceOracle;

impl PriceOracle {
    // ─── Oracle Address ─────────────────────────────

    /// Set the address of the SEP-40 oracle contract.
    pub fn set_oracle_address(env: &Env, oracle_address: &Address) {
        env.storage()
            .instance()
            .set(&LendingKey::OracleAddress, oracle_address);
    }

    /// Retrieve the configured oracle address, if any.
    pub fn get_oracle_address_optional(env: &Env) -> Option<Address> {
        env.storage().instance().get(&LendingKey::OracleAddress)
    }

    /// Retrieve the configured oracle address.
    pub fn get_oracle_address(env: &Env) -> Result<Address, ContractError> {
        Self::get_oracle_address_optional(env).ok_or(ContractError::OracleNotConfigured)
    }

    // ─── Configurable Guardrail Parameters ──────────

    /// Set the maximum acceptable age (seconds) for price data.
    ///
    /// Any price older than `max_age` seconds relative to the current ledger
    /// timestamp will be rejected as stale.
    pub fn set_max_age(env: &Env, max_age: u64) {
        env.storage()
            .instance()
            .set(&LendingKey::OracleMaxAge, &max_age);
    }

    /// Get the configured maximum age. Returns [`DEFAULT_MAX_AGE`] if not set
    /// or if the stored value is `0`.
    pub fn get_max_age(env: &Env) -> u64 {
        match env
            .storage()
            .instance()
            .get::<_, u64>(&LendingKey::OracleMaxAge)
        {
            Some(max_age) if max_age > 0 => max_age,
            _ => DEFAULT_MAX_AGE,
        }
    }

    /// Set the minimum acceptable *normalized* price (floor).
    ///
    /// After decimal normalization the price must be ≥ `min_price`.
    /// Set to `0` to disable the floor (default behaviour).
    pub fn set_min_price(env: &Env, min_price: i128) {
        env.storage()
            .instance()
            .set(&LendingKey::OracleMinPrice, &min_price);
    }

    /// Get the configured minimum price floor. Returns `0` if not set.
    pub fn get_min_price(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&LendingKey::OracleMinPrice)
            .unwrap_or(0_i128)
    }

    // ─── Per-Asset Guardrail Config ─────────────────

    /// Validate a per-asset oracle configuration.
    pub fn validate_asset_config(config: &OracleAssetConfig) -> Result<(), ContractError> {
        if config.min_price < 0 || config.max_price < 0 {
            return Err(ContractError::InvalidOracleConfig);
        }
        if config.min_price > 0 && config.max_price > 0 && config.min_price >= config.max_price {
            return Err(ContractError::InvalidOracleConfig);
        }
        Ok(())
    }

    /// Store a validated per-asset oracle configuration.
    pub fn set_asset_config(
        env: &Env,
        asset: &Address,
        config: &OracleAssetConfig,
    ) -> Result<(), ContractError> {
        Self::validate_asset_config(config)?;
        env.storage()
            .instance()
            .set(&LendingKey::OracleAssetConfig(asset.clone()), config);
        Ok(())
    }

    /// Read the per-asset oracle configuration, if set.
    pub fn get_asset_config(env: &Env, asset: &Address) -> Option<OracleAssetConfig> {
        env.storage()
            .instance()
            .get(&LendingKey::OracleAssetConfig(asset.clone()))
    }

    /// Remove the per-asset oracle configuration for `asset`.
    pub fn clear_asset_config(env: &Env, asset: &Address) {
        env.storage()
            .instance()
            .remove(&LendingKey::OracleAssetConfig(asset.clone()));
    }

    // ─── Guarded Price Fetch ────────────────────────

    /// Fetch the price for `asset` with full production guardrails.
    ///
    /// Returns `Result::Err` with a typed [`ContractError`] when any guardrail
    /// fails (including staleness). The call does not write to storage.
    ///
    /// Guardrails:
    /// 1. Oracle address must be configured
    /// 2. Rejects missing prices (`None` from oracle)
    /// 3. Rejects zero or negative raw prices
    /// 4. Rejects stale prices (age > max age)
    /// 5. Normalizes decimals to 18-decimal precision using checked math
    /// 6. Enforces the minimum price floor after normalization
    /// 7. Enforces the maximum price ceiling after normalization when set
    pub fn try_get_price(env: &Env, asset: &Address) -> Result<i128, ContractError> {
        let oracle_address = Self::get_oracle_address(env)?;
        let price_feed_client = PriceFeedClient::new(env, &oracle_address);

        // 1. Fetch price - reject if missing
        let asset_enum = Asset::Stellar(asset.clone());
        let price_data: PriceData = price_feed_client
            .lastprice(&asset_enum)
            .ok_or(ContractError::PriceNotAvailable)?;

        // 2. Reject zero or negative raw price
        if price_data.price <= 0 {
            return Err(ContractError::InvalidPrice);
        }

        // Resolve per-asset config, falling back to the global values
        let (max_age, min_price, max_price) = match Self::get_asset_config(env, asset) {
            Some(config) => (
                if config.max_age == 0 {
                    Self::get_max_age(env)
                } else {
                    config.max_age
                },
                config.min_price,
                config.max_price,
            ),
            None => (Self::get_max_age(env), Self::get_min_price(env), 0_i128),
        };

        // 3. Staleness check - configurable max age
        let current_time = env.ledger().timestamp();
        if price_data.timestamp > current_time {
            // Reject prices that are too far in the future
            let future_delta = price_data
                .timestamp
                .checked_sub(current_time)
                .ok_or(ContractError::OraclePriceInFuture)?;
            if future_delta > MAX_FUTURE_TIME {
                return Err(ContractError::OraclePriceInFuture);
            }
        } else {
            // Price is in the past or present, check staleness
            let price_age = current_time
                .checked_sub(price_data.timestamp)
                .ok_or(ContractError::StalePrice)?;
            if price_age > max_age {
                return Err(ContractError::StalePrice);
            }
        }

        // 4. Decimal normalization (target = 18 decimals, overflow-safe)
        let oracle_decimals = price_feed_client.decimals();
        let normalized_price = Self::normalize_price(price_data.price, oracle_decimals)?;

        // 5. Minimum price floor
        if min_price > 0 && normalized_price < min_price {
            return Err(ContractError::PriceBelowFloor);
        }

        // 6. Maximum price ceiling (0 disables the ceiling)
        if max_price > 0 && normalized_price > max_price {
            return Err(ContractError::PriceAboveCeiling);
        }

        Ok(normalized_price)
    }

    /// Fetch the price for `asset` with full production guardrails.
    ///
    /// Panic wrapper around [`try_get_price`] using typed [`ContractError`] codes
    /// (via `panic_with_error`). Prefer [`try_get_price`] in new code that can
    /// propagate `Result`.
    pub fn get_price(env: &Env, asset: &Address) -> i128 {
        Self::try_get_price(env, asset).unwrap_or_else(|e| panic_with_error!(env, e))
    }

    /// Canonical safe entry point - alias for [`get_price`].
    ///
    /// Provided for readability at call sites that want to emphasise the
    /// guarded nature of the price fetch.
    pub fn get_guarded_price(env: &Env, asset: &Address) -> i128 {
        Self::get_price(env, asset)
    }

    /// Fetch raw [`PriceData`] from the oracle with basic availability check.
    ///
    /// This still rejects missing prices but does **not** apply staleness,
    /// validity, or floor checks. Use only for informational / diagnostic
    /// purposes - never in risk-sensitive code paths.
    pub fn get_raw_price_data(env: &Env, asset: &Address) -> Result<PriceData, ContractError> {
        let oracle_address = Self::get_oracle_address(env)?;
        let price_feed_client = PriceFeedClient::new(env, &oracle_address);
        let asset_enum = Asset::Stellar(asset.clone());
        price_feed_client
            .lastprice(&asset_enum)
            .ok_or(ContractError::PriceNotAvailable)
    }

    // ─── Internal Helpers ───────────────────────────

    /// Normalize a price from `oracle_decimals` to 18-decimal precision.
    ///
    /// Uses checked arithmetic to prevent silent overflow.
    fn normalize_price(raw_price: i128, oracle_decimals: u32) -> Result<i128, ContractError> {
        let oracle_decimals =
            i32::try_from(oracle_decimals).map_err(|_| ContractError::PriceScalingOverflow)?;
        let decimals_diff = 18_i32
            .checked_sub(oracle_decimals)
            .ok_or(ContractError::PriceScalingOverflow)?;
        if decimals_diff >= 0 {
            let scale_factor = 10_i128
                .checked_pow(decimals_diff as u32)
                .ok_or(ContractError::PriceScalingOverflow)?;
            raw_price
                .checked_mul(scale_factor)
                .ok_or(ContractError::PriceScalingOverflow)
        } else {
            let scale_digits = decimals_diff
                .checked_neg()
                .and_then(|value| u32::try_from(value).ok())
                .ok_or(ContractError::PriceScalingOverflow)?;
            let scale_factor = 10_i128
                .checked_pow(scale_digits)
                .ok_or(ContractError::PriceScalingOverflow)?;
            raw_price
                .checked_div(scale_factor)
                .ok_or(ContractError::PriceScalingOverflow)
        }
    }
}
