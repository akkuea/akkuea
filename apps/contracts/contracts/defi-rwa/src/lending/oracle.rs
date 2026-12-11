use crate::oracle_types::{Asset, PriceData, PriceFeedClient};
use soroban_sdk::{panic_with_error, Address, Env};

use crate::access::ContractError;

use super::keys::{lending_bump, AssetOracleConfig, LendingKey, OraclePriceSnapshot};
use super::valuation::{Rounding, Valuation};

/// Default maximum age for price data (1 hour in seconds).
const DEFAULT_MAX_AGE: u64 = 3600;

/// Maximum acceptable time in the future for a price timestamp.
/// Allows for small clock drift between nodes.
const MAX_FUTURE_TIME: u64 = 5; // 5 seconds

/// Maximum number of recent oracle records inspected by the deviation guard.
pub const MAX_DEVIATION_RECORDS: u32 = 20;

/// Minimum valid non-stale records needed when the deviation guard is active.
pub const MIN_DEVIATION_RECORDS: usize = 2;

/// Maximum configurable deviation in basis points (100% = 10_000 bps).
pub const MAX_DEVIATION_BPS: u32 = 10_000;

/// Oracle price consumer with production-grade guardrails.
///
/// Every price-sensitive code path in the contract MUST go through
/// [`try_get_price`] (or the panic wrappers [`get_price`] / [`get_guarded_price`])
/// so that staleness, validity, bounds, and deviation checks are applied
/// uniformly without writing to persistent storage on reads.
pub struct PriceOracle;

impl PriceOracle {
    // ─── Oracle Address ─────────────────────────────

    /// Set the address of the SEP-40 oracle contract.
    pub fn set_oracle_address(env: &Env, oracle_address: &Address) {
        env.storage()
            .instance()
            .set(&LendingKey::OracleAddress, oracle_address);
    }

    /// Retrieve the configured oracle address.
    pub fn get_oracle_address(env: &Env) -> Result<Address, ContractError> {
        env.storage()
            .instance()
            .get(&LendingKey::OracleAddress)
            .ok_or(ContractError::OracleNotConfigured)
    }

    // ─── Configurable Guardrail Parameters ──────────

    /// Set the maximum acceptable age (seconds) for price data.
    ///
    /// Passing `0` clears the override so [`get_max_age`] restores
    /// [`DEFAULT_MAX_AGE`] (3600 seconds).
    pub fn set_max_age(env: &Env, max_age: u64) {
        if max_age == 0 {
            env.storage().instance().remove(&LendingKey::OracleMaxAge);
        } else {
            env.storage()
                .instance()
                .set(&LendingKey::OracleMaxAge, &max_age);
        }
    }

    /// Get the configured maximum age. Returns [`DEFAULT_MAX_AGE`] if not set.
    pub fn get_max_age(env: &Env) -> u64 {
        env.storage()
            .instance()
            .get(&LendingKey::OracleMaxAge)
            .unwrap_or(DEFAULT_MAX_AGE)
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

    // ─── Snapshot storage ───────────────────────────

    /// Read the last stored oracle snapshot for `asset`, if any.
    pub fn get_last_oracle_price(env: &Env, asset: &Address) -> Option<OraclePriceSnapshot> {
        let key = LendingKey::LastOraclePrice(asset.clone());
        env.storage().persistent().get(&key)
    }

    // ─── Per-Asset Guardrail Configuration ──────────

    /// Validate and store per-asset guardrail parameters.
    pub fn set_asset_config(
        env: &Env,
        asset: &Address,
        config: &AssetOracleConfig,
    ) -> Result<(), ContractError> {
        if config.min_price < 0 || config.max_price < 0 {
            return Err(ContractError::InvalidOracleConfig);
        }
        if config.max_price > 0 && config.min_price >= config.max_price {
            return Err(ContractError::InvalidOracleConfig);
        }
        if config.max_deviation_bps > MAX_DEVIATION_BPS {
            return Err(ContractError::InvalidOracleConfig);
        }
        if config.history_records > MAX_DEVIATION_RECORDS {
            return Err(ContractError::InvalidOracleConfig);
        }
        if config.max_deviation_bps > 0 && (config.history_records as usize) < MIN_DEVIATION_RECORDS
        {
            return Err(ContractError::InvalidOracleConfig);
        }

        let key = LendingKey::AssetOracleConfig(asset.clone());
        env.storage().persistent().set(&key, config);
        env.storage().persistent().extend_ttl(
            &key,
            lending_bump::PERSISTENT_BUMP,
            lending_bump::PERSISTENT_BUMP,
        );
        Ok(())
    }

    /// Read per-asset guardrail parameters if configured (no fallback).
    pub fn get_asset_config(env: &Env, asset: &Address) -> Option<AssetOracleConfig> {
        let key = LendingKey::AssetOracleConfig(asset.clone());
        env.storage().persistent().get(&key)
    }

    /// Clear per-asset overrides so `asset` falls back to global config.
    pub fn clear_asset_config(env: &Env, asset: &Address) {
        let key = LendingKey::AssetOracleConfig(asset.clone());
        env.storage().persistent().remove(&key);
    }

    fn effective_config(env: &Env, asset: &Address) -> AssetOracleConfig {
        if let Some(mut cfg) = Self::get_asset_config(env, asset) {
            if cfg.max_age == 0 {
                cfg.max_age = Self::get_max_age(env);
            }
            return cfg;
        }
        AssetOracleConfig {
            max_age: Self::get_max_age(env),
            min_price: Self::get_min_price(env),
            max_price: 0,
            max_deviation_bps: 0,
            history_records: 0,
        }
    }

    // ─── Guarded Price Fetch ────────────────────────

    /// Fetch the price for `asset` with full production guardrails.
    ///
    /// Returns `Result::Err` with a typed [`ContractError`] when any guardrail
    /// fails. Performs no persistent storage writes so view calls remain pure.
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

        let effective = Self::effective_config(env, asset);

        // 3. Staleness and future timestamp checks
        let current_time = env.ledger().timestamp();
        let max_age = effective.max_age;
        Self::validate_timestamp(price_data.timestamp, current_time, max_age)?;

        // 4. Decimal normalization (target = 18 decimals, overflow-safe)
        let oracle_decimals = price_feed_client.decimals();
        let normalized_price = Self::normalize_price(price_data.price, oracle_decimals)?;

        // 5. Per-asset (or fallback global) floor and ceiling checks
        if effective.min_price > 0 && normalized_price < effective.min_price {
            return Err(ContractError::PriceBelowFloor);
        }
        if effective.max_price > 0 && normalized_price > effective.max_price {
            return Err(ContractError::PriceAboveCeiling);
        }

        // 6. Deviation guard against recent non-stale median reference
        if effective.max_deviation_bps > 0 && effective.history_records > 0 {
            let reference_price = Self::compute_reference_price(
                &price_feed_client,
                &asset_enum,
                oracle_decimals,
                current_time,
                max_age,
                effective.history_records,
            )?;
            let diff = if normalized_price >= reference_price {
                normalized_price.checked_sub(reference_price)
            } else {
                reference_price.checked_sub(normalized_price)
            }
            .ok_or(ContractError::BalanceOverflow)?;
            let max_allowed_diff = Valuation::mul_div(
                reference_price,
                effective.max_deviation_bps as i128,
                10_000,
                Rounding::Down,
            )?;
            if diff > max_allowed_diff {
                return Err(ContractError::PriceDeviationExceeded);
            }
        }

        Ok(normalized_price)
    }

    fn validate_timestamp(
        timestamp: u64,
        current_time: u64,
        max_age: u64,
    ) -> Result<(), ContractError> {
        if timestamp > current_time {
            let future_delta = timestamp
                .checked_sub(current_time)
                .ok_or(ContractError::OraclePriceInFuture)?;
            if future_delta > MAX_FUTURE_TIME {
                return Err(ContractError::OraclePriceInFuture);
            }
        } else {
            let price_age = current_time
                .checked_sub(timestamp)
                .ok_or(ContractError::StalePrice)?;
            if price_age > max_age {
                return Err(ContractError::StalePrice);
            }
        }
        Ok(())
    }

    /// Fetch the last `records` from the SEP-40 feed, keep only valid fresh
    /// ticks, and return their median (checked arithmetic, stack-only).
    fn compute_reference_price(
        price_feed_client: &PriceFeedClient,
        asset_enum: &Asset,
        oracle_decimals: u32,
        current_time: u64,
        max_age: u64,
        records: u32,
    ) -> Result<i128, ContractError> {
        let limit = records.min(MAX_DEVIATION_RECORDS);
        let history = price_feed_client
            .prices(asset_enum, &limit)
            .ok_or(ContractError::InsufficientPriceHistory)?;

        let mut samples = [0_i128; MAX_DEVIATION_RECORDS as usize];
        let mut count: usize = 0;

        for entry in history.iter() {
            if count >= limit as usize {
                break;
            }
            if entry.price <= 0 {
                continue;
            }
            if Self::validate_timestamp(entry.timestamp, current_time, max_age).is_err() {
                continue;
            }
            let normalized = Self::normalize_price(entry.price, oracle_decimals)?;
            samples[count] = normalized;
            count += 1;
        }

        if count < MIN_DEVIATION_RECORDS {
            return Err(ContractError::InsufficientPriceHistory);
        }

        // Insertion sort over bounded slice (N <= 20)
        for i in 1..count {
            let key = samples[i];
            let mut j = i;
            while j > 0 && samples[j - 1] > key {
                samples[j] = samples[j - 1];
                j -= 1;
            }
            samples[j] = key;
        }

        let mid = count / 2;
        if count % 2 == 1 {
            Ok(samples[mid])
        } else {
            samples[mid - 1]
                .checked_add(samples[mid])
                .and_then(|sum| sum.checked_div(2))
                .ok_or(ContractError::BalanceOverflow)
        }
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
