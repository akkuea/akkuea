use soroban_sdk::{contracttype, Address, Env, String, Vec};

use crate::access::ContractError;

use super::interest::PRECISION;
use super::keys::{lending_bump, LendingKey};

/// Default debt, in pool asset base units, below which a liquidation may close
/// the whole position regardless of the close factor (1 token at 7 decimals).
pub const DEFAULT_MIN_POSITION_DEBT: i128 = 10_000_000;

/// Maximum number of collateral assets allowed on a single pool's allowlist.
pub const MAX_POOL_COLLATERAL_ASSETS: u32 = 20;

/// Lending pool configuration and state
#[derive(Clone)]
#[contracttype]
pub struct LendingPool {
    /// Unique pool identifier
    pub id: String,
    /// Pool display name
    pub name: String,
    /// Asset symbol (e.g., "USDC")
    pub asset: String,
    /// Asset contract address
    pub asset_address: Address,
    /// Collateral factor (e.g., 75% = 750000000000000000)
    pub collateral_factor: i128,
    /// Liquidation threshold (e.g., 80% = 800000000000000000)
    pub liquidation_threshold: i128,
    /// Liquidation penalty (e.g., 5% = 50000000000000000)
    pub liquidation_penalty: i128,
    /// Close factor - max % of debt liquidatable per tx (e.g., 50% = 500000000000000000)
    pub close_factor: i128,
    /// Reserve factor in basis points (e.g., 1000 = 10%)
    pub reserve_factor: u32,
    /// Whether pool is active
    pub is_active: bool,
    /// Pool creation timestamp
    pub created_at: u64,
}

/// Pool storage helpers
pub struct PoolStorage;

#[allow(dead_code)]
impl PoolStorage {
    /// Store lending pool
    pub fn set(env: &Env, pool: &LendingPool) {
        let key = LendingKey::Pool(pool.id.clone());
        env.storage().persistent().set(&key, pool);
        env.storage().persistent().extend_ttl(
            &key,
            lending_bump::PERSISTENT_BUMP,
            lending_bump::PERSISTENT_BUMP,
        );
    }

    /// Get lending pool by ID
    pub fn get(env: &Env, pool_id: &String) -> Option<LendingPool> {
        let key = LendingKey::Pool(pool_id.clone());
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
    }

    /// Check if pool exists
    pub fn exists(env: &Env, pool_id: &String) -> bool {
        let key = LendingKey::Pool(pool_id.clone());
        env.storage().persistent().has(&key)
    }

    /// Get total deposits for pool
    pub fn get_total_deposits(env: &Env, pool_id: &String) -> i128 {
        let key = LendingKey::PoolTotalDeposits(pool_id.clone());
        env.storage().persistent().get(&key).unwrap_or(0)
    }

    /// Set total deposits for pool
    pub fn set_total_deposits(env: &Env, pool_id: &String, amount: i128) {
        let key = LendingKey::PoolTotalDeposits(pool_id.clone());
        env.storage().persistent().set(&key, &amount);
        env.storage().persistent().extend_ttl(
            &key,
            lending_bump::PERSISTENT_BUMP,
            lending_bump::PERSISTENT_BUMP,
        );
    }

    /// Get total borrows for pool
    pub fn get_total_borrows(env: &Env, pool_id: &String) -> i128 {
        let key = LendingKey::PoolTotalBorrows(pool_id.clone());
        env.storage().persistent().get(&key).unwrap_or(0)
    }

    /// Set total borrows for pool
    pub fn set_total_borrows(env: &Env, pool_id: &String, amount: i128) {
        let key = LendingKey::PoolTotalBorrows(pool_id.clone());
        env.storage().persistent().set(&key, &amount);
        env.storage().persistent().extend_ttl(
            &key,
            lending_bump::PERSISTENT_BUMP,
            lending_bump::PERSISTENT_BUMP,
        );
    }

    /// Get pool reserves
    pub fn get_reserves(env: &Env, pool_id: &String) -> i128 {
        let key = LendingKey::PoolReserves(pool_id.clone());
        env.storage().persistent().get(&key).unwrap_or(0)
    }

    /// Set pool reserves
    pub fn set_reserves(env: &Env, pool_id: &String, amount: i128) {
        let key = LendingKey::PoolReserves(pool_id.clone());
        env.storage().persistent().set(&key, &amount);
        env.storage().persistent().extend_ttl(
            &key,
            lending_bump::PERSISTENT_BUMP,
            lending_bump::PERSISTENT_BUMP,
        );
    }

    /// Add to pool reserves
    pub fn add_reserves(env: &Env, pool_id: &String, amount: i128) -> Result<(), ContractError> {
        let current = Self::get_reserves(env, pool_id);
        let updated = current
            .checked_add(amount)
            .ok_or(ContractError::BalanceOverflow)?;
        Self::set_reserves(env, pool_id, updated);
        Ok(())
    }

    /// Get the debt below which a liquidation may close the whole position
    pub fn get_min_position_debt(env: &Env, pool_id: &String) -> i128 {
        let key = LendingKey::PoolMinPositionDebt(pool_id.clone());
        env.storage()
            .persistent()
            .get(&key)
            .unwrap_or(DEFAULT_MIN_POSITION_DEBT)
    }

    /// Set the debt below which a liquidation may close the whole position
    pub fn set_min_position_debt(env: &Env, pool_id: &String, amount: i128) {
        let key = LendingKey::PoolMinPositionDebt(pool_id.clone());
        env.storage().persistent().set(&key, &amount);
        env.storage().persistent().extend_ttl(
            &key,
            lending_bump::PERSISTENT_BUMP,
            lending_bump::PERSISTENT_BUMP,
        );
    }

    /// Get the per-pool collateral allowlist
    pub fn get_collateral_allowlist(env: &Env, pool_id: &String) -> Vec<Address> {
        let key = LendingKey::PoolCollateralAllowlist(pool_id.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(
                &key,
                lending_bump::PERSISTENT_BUMP,
                lending_bump::PERSISTENT_BUMP,
            );
            env.storage()
                .persistent()
                .get(&key)
                .unwrap_or(Vec::new(env))
        } else {
            Vec::new(env)
        }
    }

    /// Return whether `asset` is on `pool_id`'s collateral allowlist
    pub fn is_collateral_allowed(env: &Env, pool_id: &String, asset: &Address) -> bool {
        let list = Self::get_collateral_allowlist(env, pool_id);
        list.contains(asset)
    }

    /// Add `asset` to `pool_id`'s collateral allowlist.
    ///
    /// Returns `Ok(true)` if added, `Ok(false)` if already present (no-op), or
    /// `Err(ContractError::CollateralAllowlistFull)` if the list is at capacity.
    pub fn allow_collateral(
        env: &Env,
        pool_id: &String,
        asset: &Address,
    ) -> Result<bool, ContractError> {
        let key = LendingKey::PoolCollateralAllowlist(pool_id.clone());
        let mut list = Self::get_collateral_allowlist(env, pool_id);
        if list.contains(asset) {
            return Ok(false);
        }
        if list.len() >= MAX_POOL_COLLATERAL_ASSETS {
            return Err(ContractError::CollateralAllowlistFull);
        }
        list.push_back(asset.clone());
        env.storage().persistent().set(&key, &list);
        env.storage().persistent().extend_ttl(
            &key,
            lending_bump::PERSISTENT_BUMP,
            lending_bump::PERSISTENT_BUMP,
        );
        Ok(true)
    }

    /// Remove `asset` from `pool_id`'s collateral allowlist if present.
    ///
    /// Returns `true` if removed, `false` if not present.
    pub fn disallow_collateral(env: &Env, pool_id: &String, asset: &Address) -> bool {
        let key = LendingKey::PoolCollateralAllowlist(pool_id.clone());
        let list = Self::get_collateral_allowlist(env, pool_id);
        let mut updated = Vec::new(env);
        let mut removed = false;
        for existing in list.iter() {
            if &existing == asset {
                removed = true;
            } else {
                updated.push_back(existing);
            }
        }
        if removed {
            env.storage().persistent().set(&key, &updated);
            env.storage().persistent().extend_ttl(
                &key,
                lending_bump::PERSISTENT_BUMP,
                lending_bump::PERSISTENT_BUMP,
            );
        }
        removed
    }

    /// Calculate utilization rate
    pub fn calculate_utilization(
        total_deposits: i128,
        total_borrows: i128,
    ) -> Result<i128, ContractError> {
        if total_deposits == 0 {
            return Ok(0);
        }
        total_borrows
            .checked_mul(PRECISION)
            .and_then(|value| value.checked_div(total_deposits))
            .ok_or(ContractError::BalanceOverflow)
    }

    /// Calculate available liquidity
    pub fn calculate_available_liquidity(
        total_deposits: i128,
        total_borrows: i128,
    ) -> Result<i128, ContractError> {
        if total_deposits <= total_borrows {
            return Ok(0);
        }
        total_deposits
            .checked_sub(total_borrows)
            .ok_or(ContractError::BalanceOverflow)
    }

    /// Get pool list
    pub fn get_list(env: &Env) -> Vec<String> {
        let key = LendingKey::PoolList;
        env.storage()
            .persistent()
            .get(&key)
            .unwrap_or(Vec::new(env))
    }

    /// Add pool to list
    pub fn add_to_list(env: &Env, pool_id: &String) {
        let key = LendingKey::PoolList;
        let mut list = Self::get_list(env);
        list.push_back(pool_id.clone());
        env.storage().persistent().set(&key, &list);
    }

    /// Check if pool is paused
    pub fn is_paused(env: &Env, pool_id: &String) -> bool {
        let key = LendingKey::PoolPaused(pool_id.clone());
        env.storage().instance().get(&key).unwrap_or(false)
    }

    /// Set pool pause status
    pub fn set_paused(env: &Env, pool_id: &String, paused: bool) {
        let key = LendingKey::PoolPaused(pool_id.clone());
        env.storage().instance().set(&key, &paused);
    }

    /// Fail with the typed `ContractPaused` error if this pool is paused.
    pub fn require_not_paused(env: &Env, pool_id: &String) -> Result<(), ContractError> {
        if Self::is_paused(env, pool_id) {
            return Err(ContractError::ContractPaused);
        }
        Ok(())
    }
}
