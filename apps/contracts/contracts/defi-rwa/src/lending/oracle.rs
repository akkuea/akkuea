use crate::oracle_types::{Asset, PriceData, PriceFeedClient};
use soroban_sdk::{panic_with_error, Address, Env, Vec};

use crate::access::ContractError;

use super::keys::{LendingKey, OracleAssetConfig};

/// Default maximum age for price data (1 hour in seconds).
const DEFAULT_MAX_AGE: u64 = 3600;

/// Maximum acceptable time in the future for a price timestamp.
/// Allows for small clock drift between nodes.
const MAX_FUTURE_TIME: u64 = 5; // 5 seconds

/// Minimum allowed `max_deviation_bps` when the deviation guard is enabled.
const MIN_DEVIATION_BPS: u32 = 50;
/// Maximum allowed `max_deviation_bps` when the deviation guard is enabled.
const MAX_DEVIATION_BPS: u32 = 5000;
/// Minimum number of earlier reference records when the guard is enabled.
const MIN_DEVIATION_RECORDS: u32 = 3;
/// Maximum number of earlier reference records when the guard is enabled.
const MAX_DEVIATION_RECORDS: u32 = 10;
/// Maximum number of unique earlier reference entries buffered on the stack.
const MAX_REFERENCE_BUFFER: usize = (MAX_DEVIATION_RECORDS + 1) as usize;

/// The risk context in which a price is being consumed.
///
/// The deviation guard treats the two purposes differently on purpose:
///
/// * [`PricePurpose::RiskIncrease`] - used by `borrow` (and any path that
///   opens or enlarges risk). A latest price that deviates from the median of
///   the recent fresh history by more than `max_deviation_bps` is rejected
///   with [`ContractError::PriceDeviation`]. Unusable history (missing
///   `prices()`, too few fresh records, or no record matching the latest
///   timestamp) is also rejected with
///   [`ContractError::InsufficientPriceHistory`]. Waiting for the feed to
///   settle costs the borrower nothing, so failing closed is safe here.
///
/// * [`PricePurpose::Liquidation`] - used by `liquidate` and
///   `get_health_factor`. This path **never fails because of a deviation**.
///   If the latest price is outside the band, the asset is valued at the
///   reference (median) price; if it is inside the band, the latest price is
///   used. This prevents a single bad low collateral tick or high debt-asset
///   tick from liquidating a healthy position, while still allowing a genuine
///   sharp move to be liquidated once enough records confirm it (the
///   reference follows the move within `records` updates).
///
///   Trade-off: if the oracle's history is unavailable (`prices()` returns
///   `None`, the history is too short, or no record matches the latest
///   timestamp), this path falls back to the latest price exactly as before
///   the guard existed, so liquidation never freezes because of the oracle's
///   history. Only `RiskIncrease` rejects in those cases.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PricePurpose {
    RiskIncrease,
    Liquidation,
}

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
    // ─── Deviation Guard Configuration ──────────────

    /// Configure the price deviation guard.
    ///
    /// `max_deviation_bps = 0` disables the guard (the default). Otherwise
    /// `50 <= max_deviation_bps <= 5000` and `3 <= records <= 10` are
    /// required; anything else is rejected with
    /// [`ContractError::InvalidOracleDeviationConfig`].
    ///
    /// `records` is the number of *earlier* records the reference needs; it
    /// does not count the latest record.
    pub fn set_oracle_deviation_config(
        env: &Env,
        max_deviation_bps: u32,
        records: u32,
    ) -> Result<(), ContractError> {
        if max_deviation_bps != 0
            && (!(MIN_DEVIATION_BPS..=MAX_DEVIATION_BPS).contains(&max_deviation_bps)
                || !(MIN_DEVIATION_RECORDS..=MAX_DEVIATION_RECORDS).contains(&records))
        {
            return Err(ContractError::InvalidOracleDeviationConfig);
        }
        env.storage()
            .instance()
            .set(&LendingKey::OracleMaxDeviationBps, &max_deviation_bps);
        env.storage()
            .instance()
            .set(&LendingKey::OracleDeviationRecords, &records);
        Ok(())
    }

    /// Read the deviation guard configuration as `(max_deviation_bps, records)`.
    ///
    /// Returns `(0, 0)` when the guard is disabled (the default).
    pub fn get_oracle_deviation_config(env: &Env) -> (u32, u32) {
        let max_deviation_bps = env
            .storage()
            .instance()
            .get(&LendingKey::OracleMaxDeviationBps)
            .unwrap_or(0_u32);
        let records = env
            .storage()
            .instance()
            .get(&LendingKey::OracleDeviationRecords)
            .unwrap_or(0_u32);
        (max_deviation_bps, records)
    }

    // ─── Snapshot storage ───────────────────────────

    /// Persist a validated price snapshot (price + timestamp) for `asset`.
    fn store_price_snapshot(env: &Env, asset: &Address, snapshot: &OraclePriceSnapshot) {
        let key = LendingKey::LastOraclePrice(asset.clone());
        env.storage().persistent().set(&key, snapshot);
        env.storage().persistent().extend_ttl(
            &key,
            lending_bump::PERSISTENT_BUMP,
            lending_bump::PERSISTENT_BUMP,
        );
    }

    /// Read the last validated oracle snapshot for `asset`, if any.
    pub fn get_last_oracle_price(env: &Env, asset: &Address) -> Option<OraclePriceSnapshot> {
        let key = LendingKey::LastOraclePrice(asset.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(
                &key,
                lending_bump::PERSISTENT_BUMP,
                lending_bump::PERSISTENT_BUMP,
            );
            env.storage().persistent().get(&key)
        } else {
            None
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
        Self::try_get_price_for_purpose(env, asset, PricePurpose::RiskIncrease)
    }

    /// Fetch the price for `asset` with full production guardrails, applying
    /// the deviation policy for the given [`PricePurpose`].
    ///
    /// See [`PricePurpose`] for the exact policy. When the deviation guard is
    /// disabled (`max_deviation_bps == 0`) this behaves exactly like the
    /// original guard.
    pub fn try_get_price_for_purpose(
        env: &Env,
        asset: &Address,
        purpose: PricePurpose,
    ) -> Result<i128, ContractError> {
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
        let max_age = Self::get_max_age(env);
        Self::check_timestamp_freshness(price_data.timestamp, current_time, max_age)?;

        // 4. Decimal normalization (target = 18 decimals, overflow-safe)
        let oracle_decimals = price_feed_client.decimals();
        let normalized_price = Self::normalize_price(price_data.price, oracle_decimals)?;

        // 5. Minimum price floor
        let min_price = Self::get_min_price(env);
        if min_price > 0 && normalized_price < min_price {
            return Err(ContractError::PriceBelowFloor);
        }

        // 6. Deviation guard (when enabled)
        let (max_deviation_bps, records) = Self::get_oracle_deviation_config(env);
        let effective_price = if max_deviation_bps == 0 {
            normalized_price
        } else {
            Self::apply_deviation_guard(
                &price_feed_client,
                &asset_enum,
                price_data.timestamp,
                normalized_price,
                oracle_decimals,
                current_time,
                max_age,
                max_deviation_bps,
                records,
                purpose,
            )?
        };

        // 7. Persist price + timestamp together in contract storage
        let snapshot = OraclePriceSnapshot {
            price: effective_price,
            timestamp: price_data.timestamp,
        };
        Self::store_price_snapshot(env, asset, &snapshot);

        Ok(effective_price)
    }

    /// Check that `timestamp` is not too far in the future and not stale
    /// relative to `current_time` under `max_age`.
    fn check_timestamp_freshness(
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

    /// Apply the deviation guard for `purpose`, returning the price to use.
    ///
    /// `latest` is the already-validated, normalized latest price.
    #[allow(clippy::too_many_arguments)]
    fn apply_deviation_guard(
        price_feed_client: &PriceFeedClient,
        asset_enum: &Asset,
        latest_timestamp: u64,
        latest: i128,
        oracle_decimals: u32,
        current_time: u64,
        max_age: u64,
        max_deviation_bps: u32,
        records: u32,
        purpose: PricePurpose,
    ) -> Result<i128, ContractError> {
        // Bound the number of records read from the oracle (records + 1 <= 11).
        let request_count = records
            .checked_add(1)
            .ok_or(ContractError::InsufficientPriceHistory)?;

        // 5. Minimum price floor
        if min_price > 0 && normalized_price < min_price {
            return Err(ContractError::PriceBelowFloor);
        }

        // 6. Maximum price ceiling (0 disables the ceiling)
        if max_price > 0 && normalized_price > max_price {
            return Err(ContractError::PriceAboveCeiling);
        }
        let history: Option<Vec<PriceData>> = price_feed_client.prices(asset_enum, &request_count);

        let reference = match history {
            None => {
                return match purpose {
                    PricePurpose::RiskIncrease => Err(ContractError::InsufficientPriceHistory),
                    PricePurpose::Liquidation => Ok(latest),
                };
            }
            Some(records_vec) => Self::build_reference(
                &records_vec,
                latest_timestamp,
                oracle_decimals,
                current_time,
                max_age,
                records,
            ),
        };

        let reference = match reference {
            Some(reference) => reference,
            None => {
                return match purpose {
                    PricePurpose::RiskIncrease => Err(ContractError::InsufficientPriceHistory),
                    PricePurpose::Liquidation => Ok(latest),
                };
            }
        };

        let deviation_bps = Self::deviation_bps(latest, reference)?;
        if deviation_bps > max_deviation_bps {
            match purpose {
                PricePurpose::RiskIncrease => Err(ContractError::PriceDeviation),
                PricePurpose::Liquidation => Ok(reference),
            }
        } else {
            Ok(latest)
        }
    }

    /// Compute `|latest - reference| * 10_000 / reference` with checked math.
    fn deviation_bps(latest: i128, reference: i128) -> Result<u32, ContractError> {
        let denom = u128::try_from(reference).map_err(|_| ContractError::InvalidPrice)?;
        if denom == 0 {
            return Err(ContractError::InvalidPrice);
        }
        let diff = latest.abs_diff(reference);
        let numerator = diff
            .checked_mul(10_000)
            .ok_or(ContractError::PriceScalingOverflow)?;
        let bps = numerator
            .checked_div(denom)
            .ok_or(ContractError::PriceScalingOverflow)?;
        Ok(u32::try_from(bps).unwrap_or(u32::MAX))
    }

    /// Build the reference (median) price from the returned history.
    ///
    /// Returns `None` when the history is unusable: no record matches the
    /// latest timestamp, or fewer than `records` usable earlier records
    /// remain. Ordering of the returned records is never trusted.
    fn build_reference(
        records_vec: &Vec<PriceData>,
        latest_timestamp: u64,
        oracle_decimals: u32,
        current_time: u64,
        max_age: u64,
        records: u32,
    ) -> Option<i128> {
        // Identify the latest record by timestamp; never by position.
        let found_latest = records_vec.iter().any(|r| r.timestamp == latest_timestamp);
        if !found_latest {
            return None;
        }

        // Collect usable earlier records, deduplicating by timestamp (keep the
        // lowest price so the result does not depend on the returned order).
        // `request_count = records + 1 <= 11`, so a fixed stack buffer holds
        // every unique earlier record with zero Soroban host allocations.
        let mut timestamps = [0_u64; MAX_REFERENCE_BUFFER];
        let mut prices = [0_i128; MAX_REFERENCE_BUFFER];
        let mut count: usize = 0;

        for record in records_vec.iter() {
            if record.timestamp >= latest_timestamp || record.price <= 0 {
                continue;
            }
            if Self::check_timestamp_freshness(record.timestamp, current_time, max_age).is_err() {
                continue;
            }
            let normalized = match Self::normalize_price(record.price, oracle_decimals) {
                Ok(price) => price,
                Err(_) => continue,
            };

            let ts_slice = &timestamps[..count];
            if let Some(idx) = ts_slice.iter().position(|&t| t == record.timestamp) {
                if normalized < prices[idx] {
                    prices[idx] = normalized;
                }
            } else if count < MAX_REFERENCE_BUFFER {
                timestamps[count] = record.timestamp;
                prices[count] = normalized;
                count += 1;
            }
        }

        let required = usize::try_from(records).ok()?;
        if count < required {
            return None;
        }

        // Sort the collected reference prices in ascending order (count <= 11).
        for i in 1..count {
            let key = prices[i];
            let mut j = i;
            while j > 0 && prices[j - 1] > key {
                prices[j] = prices[j - 1];
                j -= 1;
            }
            prices[j] = key;
        }

        let mid = count / 2;
        if count % 2 == 1 {
            Some(prices[mid])
        } else {
            let sum = prices[mid - 1].checked_add(prices[mid])?;
            sum.checked_div(2)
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
