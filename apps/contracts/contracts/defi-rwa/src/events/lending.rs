use soroban_sdk::{contractevent, Address, Env, String};

use crate::lending::OracleAssetConfig;

/// Emitted when a new lending pool is created
#[contractevent]
pub struct PoolCreated {
    pub pool_id: String,
    pub asset: String,
    pub asset_address: Address,
    pub collateral_factor: i128,
}

/// Emitted when assets are deposited into a pool
#[contractevent]
pub struct Deposit {
    pub pool_id: String,
    pub depositor: Address,
    pub amount: i128,
    pub shares_minted: i128,
    pub new_total_deposits: i128,
}

/// Emitted when assets are withdrawn from a pool
#[contractevent]
pub struct Withdraw {
    pub pool_id: String,
    pub withdrawer: Address,
    pub amount: i128,
    pub shares_burned: i128,
    pub new_total_deposits: i128,
}

/// Emitted when assets are borrowed from a pool
#[contractevent]
pub struct Borrow {
    pub pool_id: String,
    pub borrower: Address,
    pub amount: i128,
    pub collateral_amount: i128,
    pub collateral_asset: Address,
    pub health_factor: i128,
}

/// Emitted when a loan is repaid
#[contractevent]
pub struct Repay {
    pub pool_id: String,
    pub borrower: Address,
    pub amount: i128,
    pub remaining_debt: i128,
    pub collateral_released: i128,
}

/// Emitted when a borrower adds collateral to an existing position
#[contractevent]
pub struct CollateralAdded {
    pub pool_id: String,
    pub borrower: Address,
    pub amount: i128,
    /// The position's collateral after the top-up
    pub collateral_amount: i128,
}

/// Emitted when a borrower withdraws excess collateral
#[contractevent]
pub struct CollateralWithdrawn {
    pub pool_id: String,
    pub borrower: Address,
    pub amount: i128,
    /// The position's collateral after the withdrawal
    pub collateral_amount: i128,
}

/// Emitted when a position is liquidated
#[contractevent]
pub struct Liquidation {
    pub pool_id: String,
    pub borrower: Address,
    pub liquidator: Address,
    pub debt_repaid: i128,
    pub collateral_seized: i128,
    pub penalty: i128,
}

/// Emitted when interest is accrued
#[contractevent]
pub struct InterestAccrued {
    pub pool_id: String,
    pub interest_accrued: i128,
    pub new_index: i128,
    pub reserves_added: i128,
    pub timestamp: u64,
}

/// Emitted when pool parameters are updated
#[contractevent]
pub struct PoolUpdated {
    pub pool_id: String,
    pub parameter: String,
    pub old_value: i128,
    pub new_value: i128,
}

/// Emitted when a pool interest rate model is updated
#[contractevent]
pub struct InterestRateModelUpdated {
    pub pool_id: String,
    pub old_base_rate: i128,
    pub old_slope1: i128,
    pub old_slope2: i128,
    pub old_optimal_utilization: i128,
    pub new_base_rate: i128,
    pub new_slope1: i128,
    pub new_slope2: i128,
    pub new_optimal_utilization: i128,
}

/// Emitted when pool is paused/unpaused
#[contractevent]
pub struct PoolPauseToggled {
    pub pool_id: String,
    pub paused: bool,
    pub by_admin: Address,
}

/// Emitted when the oracle contract address changes
#[contractevent]
pub struct OracleAddressUpdated {
    pub caller: Address,
    pub old_address: Option<Address>,
    pub new_address: Address,
}

/// Emitted when the global oracle guardrail configuration changes
#[contractevent]
pub struct OracleConfigUpdated {
    pub caller: Address,
    pub old_max_age: u64,
    pub new_max_age: u64,
    pub old_min_price: i128,
    pub new_min_price: i128,
}

/// Emitted when a per-asset oracle configuration is set or cleared
#[contractevent]
pub struct OracleAssetConfigUpdated {
    pub caller: Address,
    pub asset: Address,
    pub old_config: Option<OracleAssetConfig>,
    pub new_config: Option<OracleAssetConfig>,
}

/// Event helper functions for lending operations
pub struct LendingEvents;

impl LendingEvents {
    /// Emitted when a new lending pool is created
    pub fn pool_created(
        env: &Env,
        pool_id: String,
        asset: String,
        asset_address: Address,
        collateral_factor: i128,
    ) {
        PoolCreated {
            pool_id,
            asset,
            asset_address,
            collateral_factor,
        }
        .publish(env);
    }

    /// Emitted when assets are deposited into a pool
    pub fn deposit(
        env: &Env,
        pool_id: String,
        depositor: Address,
        amount: i128,
        shares_minted: i128,
        new_total_deposits: i128,
    ) {
        Deposit {
            pool_id,
            depositor,
            amount,
            shares_minted,
            new_total_deposits,
        }
        .publish(env);
    }

    /// Emitted when assets are withdrawn from a pool
    pub fn withdraw(
        env: &Env,
        pool_id: String,
        withdrawer: Address,
        amount: i128,
        shares_burned: i128,
        new_total_deposits: i128,
    ) {
        Withdraw {
            pool_id,
            withdrawer,
            amount,
            shares_burned,
            new_total_deposits,
        }
        .publish(env);
    }

    /// Emitted when assets are borrowed from a pool
    pub fn borrow(
        env: &Env,
        pool_id: String,
        borrower: Address,
        amount: i128,
        collateral_amount: i128,
        collateral_asset: Address,
        health_factor: i128,
    ) {
        Borrow {
            pool_id,
            borrower,
            amount,
            collateral_amount,
            collateral_asset,
            health_factor,
        }
        .publish(env);
    }

    /// Emitted when a loan is repaid
    pub fn repay(
        env: &Env,
        pool_id: String,
        borrower: Address,
        amount: i128,
        remaining_debt: i128,
        collateral_released: i128,
    ) {
        Repay {
            pool_id,
            borrower,
            amount,
            remaining_debt,
            collateral_released,
        }
        .publish(env);
    }

    /// Emitted when collateral is added to a position
    pub fn collateral_added(
        env: &Env,
        pool_id: String,
        borrower: Address,
        amount: i128,
        collateral_amount: i128,
    ) {
        CollateralAdded {
            pool_id,
            borrower,
            amount,
            collateral_amount,
        }
        .publish(env);
    }

    /// Emitted when collateral is withdrawn from a position
    pub fn collateral_withdrawn(
        env: &Env,
        pool_id: String,
        borrower: Address,
        amount: i128,
        collateral_amount: i128,
    ) {
        CollateralWithdrawn {
            pool_id,
            borrower,
            amount,
            collateral_amount,
        }
        .publish(env);
    }

    /// Emitted when a position is liquidated
    pub fn liquidation(
        env: &Env,
        pool_id: String,
        borrower: Address,
        liquidator: Address,
        debt_repaid: i128,
        collateral_seized: i128,
        penalty: i128,
    ) {
        Liquidation {
            pool_id,
            borrower,
            liquidator,
            debt_repaid,
            collateral_seized,
            penalty,
        }
        .publish(env);
    }

    /// Emitted when interest is accrued
    pub fn interest_accrued(
        env: &Env,
        pool_id: String,
        interest_accrued: i128,
        new_index: i128,
        reserves_added: i128,
    ) {
        InterestAccrued {
            pool_id,
            interest_accrued,
            new_index,
            reserves_added,
            timestamp: env.ledger().timestamp(),
        }
        .publish(env);
    }

    /// Emitted when pool parameters are updated
    pub fn pool_updated(
        env: &Env,
        pool_id: String,
        parameter: String,
        old_value: i128,
        new_value: i128,
    ) {
        PoolUpdated {
            pool_id,
            parameter,
            old_value,
            new_value,
        }
        .publish(env);
    }

    /// Emitted when a pool interest rate model is updated
    pub fn interest_rate_model_updated(
        env: &Env,
        pool_id: String,
        old_model: crate::lending::InterestRateModel,
        new_model: crate::lending::InterestRateModel,
    ) {
        InterestRateModelUpdated {
            pool_id,
            old_base_rate: old_model.base_rate,
            old_slope1: old_model.slope1,
            old_slope2: old_model.slope2,
            old_optimal_utilization: old_model.optimal_utilization,
            new_base_rate: new_model.base_rate,
            new_slope1: new_model.slope1,
            new_slope2: new_model.slope2,
            new_optimal_utilization: new_model.optimal_utilization,
        }
        .publish(env);
    }

    /// Emitted when pool is paused/unpaused
    pub fn pool_pause_toggled(env: &Env, pool_id: String, paused: bool, by_admin: Address) {
        PoolPauseToggled {
            pool_id,
            paused,
            by_admin,
        }
        .publish(env);
    }

    /// Emitted when the oracle contract address changes
    pub fn oracle_address_updated(
        env: &Env,
        caller: Address,
        old_address: Option<Address>,
        new_address: Address,
    ) {
        OracleAddressUpdated {
            caller,
            old_address,
            new_address,
        }
        .publish(env);
    }

    /// Emitted when the global oracle guardrail configuration changes
    pub fn oracle_config_updated(
        env: &Env,
        caller: Address,
        old_max_age: u64,
        new_max_age: u64,
        old_min_price: i128,
        new_min_price: i128,
    ) {
        OracleConfigUpdated {
            caller,
            old_max_age,
            new_max_age,
            old_min_price,
            new_min_price,
        }
        .publish(env);
    }

    /// Emitted when a per-asset oracle configuration is set or cleared
    pub fn oracle_asset_config_updated(
        env: &Env,
        caller: Address,
        asset: Address,
        old_config: Option<OracleAssetConfig>,
        new_config: Option<OracleAssetConfig>,
    ) {
        OracleAssetConfigUpdated {
            caller,
            asset,
            old_config,
            new_config,
        }
        .publish(env);
    }
}
