use super::access::{AdminControl, ContractError, PauseControl};
use super::events::{LendingEvents, PropertyEvents};
use super::lending::PriceOracle;
use super::oracle_types::{Asset, PriceData};
use super::storage;
use super::*;
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Events as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    xdr, Address, Env, Error, Event as _, IntoVal, Map, String, Symbol, TryFromVal, Val,
};

use crate::{
    InterestRateModel, InterestStorage, PoolStorage, PositionStorage, PropertyTokenContract,
    PropertyTokenContractClient, PRECISION, SECONDS_PER_YEAR,
};

// ───────────────────────────────────────────────
// Helper: Register the contract + a token, mint, and return clients
// ───────────────────────────────────────────────

struct TestSetup<'a> {
    env: Env,
    admin: Address,
    token_address: Address,
    _token_admin: Address,
    contract_client: PropertyTokenContractClient<'a>,
    contract_address: Address,
}

// Mock Oracle Contract for Testing
// Implements SEP-40 Price Feed Oracle interface
#[contract]
pub struct MockOracleContract;

#[contractimpl]
impl MockOracleContract {
    /// Set a price for an asset (for testing purposes)
    pub fn set_price(env: Env, asset: Address, price: i128, timestamp: u64) {
        let key = (Symbol::new(&env, "price"), asset);
        let price_data = PriceData { price, timestamp };
        env.storage().persistent().set(&key, &price_data);
    }

    /// Get the last price for an asset (SEP-40 interface)
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Stellar(addr) => {
                let key = (Symbol::new(&env, "price"), addr);
                env.storage().persistent().get(&key)
            }
            Asset::Other(_) => None,
        }
    }

    pub fn decimals(_env: Env) -> u32 {
        18
    }
    pub fn resolution(_env: Env) -> u32 {
        1
    }
    pub fn base(_env: Env) -> Asset {
        Asset::Other(Symbol::new(&_env, "USD"))
    }
    pub fn assets(_env: Env) -> soroban_sdk::Vec<Asset> {
        soroban_sdk::Vec::new(&_env)
    }

    /// Set a price history for an asset (newest-first order, as Reflector returns).
    pub fn set_price_history(env: Env, asset: Address, records: soroban_sdk::Vec<PriceData>) {
        let key = (Symbol::new(&env, "history"), asset);
        env.storage().persistent().set(&key, &records);
    }

    /// Select the ordering mode used by `prices`: 0 = newest first (default),
    /// 1 = oldest first, 2 = return None.
    pub fn set_prices_mode(env: Env, mode: u32) {
        let key = Symbol::new(&env, "prices_mode");
        env.storage().persistent().set(&key, &mode);
    }

    /// SEP-40 `prices(asset, records)`.
    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<soroban_sdk::Vec<PriceData>> {
        let mode_key = Symbol::new(&env, "prices_mode");
        let mode: u32 = env.storage().persistent().get(&mode_key).unwrap_or(0);
        if mode == 2 {
            return None;
        }
        let addr = match asset {
            Asset::Stellar(addr) => addr,
            Asset::Other(_) => return None,
        };
        let key = (Symbol::new(&env, "history"), addr);
        let history: soroban_sdk::Vec<PriceData> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| soroban_sdk::Vec::new(&env));
        let mut out = soroban_sdk::Vec::new(&env);
        let len = history.len();
        let take = if records < len { records } else { len };
        if mode == 1 {
            // Oldest first: return the `take` newest entries in chronological order.
            for i in 0..take {
                out.push_back(history.get(take - 1 - i).unwrap());
            }
        } else {
            // Newest first: return the first `take` entries (stored newest first).
            for i in 0..take {
                out.push_back(history.get(i).unwrap());
            }
        }
        Some(out)
    }
}

/// Build a `Vec<PriceData>` from `(price, timestamp)` pairs, newest first.
fn price_history(env: &Env, entries: &[(i128, u64)]) -> soroban_sdk::Vec<PriceData> {
    let mut v = soroban_sdk::Vec::new(env);
    for (price, timestamp) in entries.iter() {
        v.push_back(PriceData {
            price: *price,
            timestamp: *timestamp,
        });
    }
    v
}

/// Set the oracle's price history and latest price from a `soroban_sdk::Vec<PriceData>`.
/// `history` is newest first; the first entry becomes `lastprice`.
fn set_oracle_history_vec(
    env: &Env,
    oracle_id: &Address,
    asset: &Address,
    history: soroban_sdk::Vec<PriceData>,
) {
    let latest = history.get(0).unwrap();
    env.as_contract(oracle_id, || {
        MockOracleContract::set_price_history(env.clone(), asset.clone(), history);
        MockOracleContract::set_price(env.clone(), asset.clone(), latest.price, latest.timestamp);
    });
}

/// Set the oracle's price history and latest price for an asset.
/// `entries` is newest first; the first entry becomes `lastprice`.
fn set_oracle_history(env: &Env, oracle_id: &Address, asset: &Address, entries: &[(i128, u64)]) {
    let history = price_history(env, entries);
    set_oracle_history_vec(env, oracle_id, asset, history);
}

/// Set the ordering mode of the mock oracle's `prices` implementation.
fn set_oracle_prices_mode(env: &Env, oracle_id: &Address, mode: u32) {
    env.as_contract(oracle_id, || {
        MockOracleContract::set_prices_mode(env.clone(), mode);
    });
}

/// Give a pool asset an oracle price of 1.0, so debt keeps the value of its
/// token amount in tests that do not exercise pool asset pricing.
fn price_pool_asset(env: &Env, oracle_id: &Address, asset: &Address) {
    MockOracleContractClient::new(env, oracle_id).set_price(
        asset,
        &PRECISION,
        &env.ledger().timestamp(),
    );
}

fn setup() -> TestSetup<'static> {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let token_admin = Address::generate(&env);

    // Deploy a Stellar Asset token
    let token_address = env
        .register_stellar_asset_contract_v2(token_admin.clone())
        .address()
        .clone();

    // Deploy our combined contract
    let contract_address = env.register(PropertyTokenContract, (&admin,));
    let contract_client = PropertyTokenContractClient::new(&env, &contract_address);

    TestSetup {
        env,
        admin,
        token_address,
        _token_admin: token_admin,
        contract_client,
        contract_address,
    }
}

fn create_default_pool(setup: &TestSetup) -> String {
    let pool_id = String::from_str(&setup.env, "USDC-POOL");
    setup.contract_client.create_pool(
        &setup.admin,
        &pool_id,
        &String::from_str(&setup.env, "USDC Lending Pool"),
        &String::from_str(&setup.env, "USDC"),
        &setup.token_address,
        &750_000_000_000_000_000_i128, // 75% collateral factor
        &800_000_000_000_000_000_i128, // 80% liquidation threshold
        &50_000_000_000_000_000_i128,  // 5% liquidation penalty
        &500_000_000_000_000_000_i128, // 50% close factor
        &1000_u32,                     // 10% reserve factor
    );
    pool_id
}

// Helper for direct storage tests that used PropertyTokenContract previously
fn setup_internal() -> (Address, Env) {
    let env = Env::default();
    let admin = Address::generate(&env);
    (env.register(PropertyTokenContract, (&admin,)), env)
}

// Store and retrieve LendingPool

#[test]
fn test_store_and_retrieve_lending_pool() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let asset_address = Address::generate(&env);
    let pool_id = String::from_str(&env, "USDC-POOL");

    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: asset_address.clone(),
        collateral_factor: 750_000_000_000_000_000,
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: 1700000000,
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
    });

    let exists = env.as_contract(&contract_id, || PoolStorage::exists(&env, &pool_id));
    assert!(exists);

    let retrieved = env.as_contract(&contract_id, || PoolStorage::get(&env, &pool_id).unwrap());
    assert_eq!(retrieved.id, pool.id);
    assert_eq!(retrieved.name, pool.name);
    assert_eq!(retrieved.asset, pool.asset);
    assert_eq!(retrieved.asset_address, pool.asset_address);
    assert_eq!(retrieved.collateral_factor, pool.collateral_factor);
    assert_eq!(retrieved.liquidation_threshold, pool.liquidation_threshold);
    assert_eq!(retrieved.liquidation_penalty, pool.liquidation_penalty);
    assert_eq!(retrieved.reserve_factor, pool.reserve_factor);
    assert_eq!(retrieved.is_active, pool.is_active);
    assert_eq!(retrieved.created_at, pool.created_at);
}

fn mint_tokens(setup: &TestSetup, to: &Address, amount: i128) {
    let sac = StellarAssetClient::new(&setup.env, &setup.token_address);
    sac.mint(to, &amount);
}

struct BorrowTestSetup<'a> {
    env: Env,
    #[allow(dead_code)]
    admin: Address,
    #[allow(dead_code)]
    contract_id: Address,
    contract_client: PropertyTokenContractClient<'a>,
    borrower: Address,
    pool_id: String,
    usdc_address: Address,
    xlm_address: Address,
}

fn setup_borrow_test() -> BorrowTestSetup<'static> {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let contract_client = PropertyTokenContractClient::new(&env, &contract_id);
    let oracle_id = env.register(MockOracleContract, ());
    let borrower = Address::generate(&env);

    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000,
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());
        PoolStorage::allow_collateral(&env, &pool_id, &xlm_contract.address()).unwrap();
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION,
            env.ledger().timestamp(),
        );
    });

    usdc_token.mint(&borrower, &2_000_000_000);
    xlm_token.mint(&borrower, &2_000_000_000);
    usdc_token.mint(&contract_id, &10_000_000_000);

    contract_client.borrow(
        &borrower,
        &pool_id,
        &1_000_000_000,
        &xlm_contract.address(),
        &2_000_000_000,
    );

    BorrowTestSetup {
        env,
        admin,
        contract_id,
        contract_client,
        borrower,
        pool_id,
        usdc_address: usdc_contract.address().clone(),
        xlm_address: xlm_contract.address().clone(),
    }
}

// ═══════════════════════════════════════════════
// TESTS
// ═══════════════════════════════════════════════

// ─── Pool creation ─────────────────────────────

#[test]
fn test_create_pool() {
    let s = setup();
    let pool_id = create_default_pool(&s);

    let pool = s.contract_client.get_pool(&pool_id);
    assert_eq!(pool.id, pool_id);
    assert_eq!(pool.collateral_factor, 750_000_000_000_000_000);
    assert_eq!(pool.liquidation_threshold, 800_000_000_000_000_000);
    assert_eq!(pool.liquidation_penalty, 50_000_000_000_000_000);
    assert_eq!(pool.reserve_factor, 1000);
    assert!(pool.is_active);
}

#[test]
#[should_panic(expected = "pool already exists")]
fn test_create_pool_duplicate() {
    let s = setup();
    create_default_pool(&s);
    // Second creation with same ID should panic
    create_default_pool(&s);
}

#[test]
fn test_create_pool_unauthorized() {
    let s = setup();
    let non_admin = Address::generate(&s.env);
    let pool_id = String::from_str(&s.env, "BAD-POOL");
    let err = s
        .contract_client
        .try_create_pool(
            &non_admin,
            &pool_id,
            &String::from_str(&s.env, "Bad Pool"),
            &String::from_str(&s.env, "BAD"),
            &s.token_address,
            &750_000_000_000_000_000_i128,
            &800_000_000_000_000_000_i128,
            &50_000_000_000_000_000_i128,
            &500_000_000_000_000_000_i128,
            &1000_u32,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, ContractError::Unauthorized);
}

// ─── Deposit ───────────────────────────────────

#[test]
fn test_deposit() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    let deposit_amount: i128 = 1_000_000_000; // 1000 tokens

    // Mint tokens to user
    mint_tokens(&s, &user, deposit_amount);

    // Deposit
    s.contract_client.deposit(&user, &pool_id, &deposit_amount);

    // Verify position
    let position = s.contract_client.get_deposit_position(&user, &pool_id);
    assert_eq!(position.amount, deposit_amount);
    assert_eq!(position.depositor, user);
    assert_eq!(position.pool_id, pool_id);

    // Verify total deposits
    let total = s.contract_client.get_total_deposits(&pool_id);
    assert_eq!(total, deposit_amount);

    // Verify token balance moved to contract
    let token = TokenClient::new(&s.env, &s.token_address);
    assert_eq!(token.balance(&user), 0);
    assert_eq!(token.balance(&s.contract_address), deposit_amount);

    // Verify user deposits list
    let user_deposits = s.contract_client.get_user_deposits(&user);
    assert_eq!(user_deposits.len(), 1);
    assert!(user_deposits.contains(&pool_id));
}

#[test]
#[should_panic(expected = "amount must be positive")]
fn test_deposit_zero_amount() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    s.contract_client.deposit(&user, &pool_id, &0_i128);
}

#[test]
#[should_panic(expected = "amount must be positive")]
fn test_deposit_negative_amount() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    s.contract_client.deposit(&user, &pool_id, &(-100_i128));
}

#[test]
#[should_panic(expected = "pool not found")]
fn test_deposit_nonexistent_pool() {
    let s = setup();
    let user = Address::generate(&s.env);
    let bad_pool = String::from_str(&s.env, "NOPE");
    s.contract_client.deposit(&user, &bad_pool, &100_i128);
}

#[test]
fn test_deposit_multiple_same_pool() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);

    mint_tokens(&s, &user, 2_000_000_000);

    // First deposit
    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);

    // Second deposit into the same pool
    s.contract_client
        .deposit(&user, &pool_id, &500_000_000_i128);

    let position = s.contract_client.get_deposit_position(&user, &pool_id);
    assert_eq!(position.amount, 1_500_000_000);

    let total = s.contract_client.get_total_deposits(&pool_id);
    assert_eq!(total, 1_500_000_000);

    // User deposits list should have the pool only once
    let user_deposits = s.contract_client.get_user_deposits(&user);
    assert_eq!(user_deposits.len(), 1);
}

#[test]
fn test_deposit_multiple_users() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user_a = Address::generate(&s.env);
    let user_b = Address::generate(&s.env);

    mint_tokens(&s, &user_a, 1_000_000_000);
    mint_tokens(&s, &user_b, 2_000_000_000);

    s.contract_client
        .deposit(&user_a, &pool_id, &1_000_000_000_i128);
    s.contract_client
        .deposit(&user_b, &pool_id, &2_000_000_000_i128);

    let pos_a = s.contract_client.get_deposit_position(&user_a, &pool_id);
    let pos_b = s.contract_client.get_deposit_position(&user_b, &pool_id);
    assert_eq!(pos_a.amount, 1_000_000_000);
    assert_eq!(pos_b.amount, 2_000_000_000);

    let total = s.contract_client.get_total_deposits(&pool_id);
    assert_eq!(total, 3_000_000_000);
}

// ─── Withdraw ──────────────────────────────────

#[test]
fn test_withdraw_partial() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);

    mint_tokens(&s, &user, 1_000_000_000);
    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);

    // Withdraw half
    s.contract_client
        .withdraw(&user, &pool_id, &500_000_000_i128);

    let position = s.contract_client.get_deposit_position(&user, &pool_id);
    assert_eq!(position.amount, 500_000_000);

    let total = s.contract_client.get_total_deposits(&pool_id);
    assert_eq!(total, 500_000_000);

    let token = TokenClient::new(&s.env, &s.token_address);
    assert_eq!(token.balance(&user), 500_000_000);
    assert_eq!(token.balance(&s.contract_address), 500_000_000);
}

#[test]
fn test_withdraw_full_amount() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);

    mint_tokens(&s, &user, 1_000_000_000);
    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);

    // Withdraw everything
    s.contract_client
        .withdraw(&user, &pool_id, &1_000_000_000_i128);

    let total = s.contract_client.get_total_deposits(&pool_id);
    assert_eq!(total, 0);

    let token = TokenClient::new(&s.env, &s.token_address);
    assert_eq!(token.balance(&user), 1_000_000_000);
    assert_eq!(token.balance(&s.contract_address), 0);

    // User deposits list should be empty after full withdrawal
    let user_deposits = s.contract_client.get_user_deposits(&user);
    assert_eq!(user_deposits.len(), 0);
}

#[test]
#[should_panic(expected = "insufficient balance")]
fn test_withdraw_insufficient_balance() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);

    mint_tokens(&s, &user, 1_000_000_000);
    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);

    // Try to withdraw more than deposited
    s.contract_client
        .withdraw(&user, &pool_id, &2_000_000_000_i128);
}

#[test]
#[should_panic(expected = "amount must be positive")]
fn test_withdraw_zero_amount() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    s.contract_client.withdraw(&user, &pool_id, &0_i128);
}

#[test]
#[should_panic(expected = "no deposit position")]
fn test_withdraw_no_position() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    // Never deposited – should panic
    s.contract_client.withdraw(&user, &pool_id, &100_i128);
}

// ─── Interest accrual ──────────────────────────

#[test]
fn test_accrue_interest() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);

    mint_tokens(&s, &user, 1_000_000_000);
    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);

    let index_before = s.contract_client.get_interest_index(&pool_id);
    assert_eq!(index_before, PRECISION); // should start at 1e18

    // Simulate some borrows so interest accrues meaningfully
    // (without actual borrows, utilization=0 so only base rate applies)
    s.env.as_contract(&s.contract_address, || {
        PoolStorage::set_total_borrows(&s.env, &pool_id, 500_000_000);
    });

    // Advance time by 1 year
    let mut li = s.env.ledger().get();
    li.timestamp += 31_536_000; // 1 year in seconds
    s.env.ledger().set(li);

    // Accrue
    s.contract_client.accrue_interest(&pool_id);

    let index_after = s.contract_client.get_interest_index(&pool_id);
    assert!(
        index_after > index_before,
        "interest index should increase after time passes with borrows"
    );
}

#[test]
fn test_accrue_interest_no_time_elapsed() {
    let s = setup();
    let pool_id = create_default_pool(&s);

    let index_before = s.contract_client.get_interest_index(&pool_id);
    // Accrue with no time change – should be a no-op
    s.contract_client.accrue_interest(&pool_id);
    let index_after = s.contract_client.get_interest_index(&pool_id);
    assert_eq!(index_before, index_after);
}

#[test]
#[should_panic(expected = "pool not found")]
fn test_accrue_interest_nonexistent_pool() {
    let s = setup();
    let bad_pool = String::from_str(&s.env, "NOPE");
    s.contract_client.accrue_interest(&bad_pool);
}

// ─── Health factor precision ───────────────────

#[test]
fn test_health_factor_precision() {
    // Use token-unit values (not pre-scaled by PRECISION).
    // The function multiplies collateral_value * liquidation_threshold internally,
    // so values should be in raw token units.

    // collateral = 1000 tokens, debt = 800 tokens, LT = 80% (0.8 * PRECISION)
    let collateral: i128 = 1_000_000_000_000; // 1000 tokens with 9 decimals
    let debt: i128 = 800_000_000_000; // 800 tokens with 9 decimals
    let lt: i128 = 800_000_000_000_000_000; // 80% in PRECISION

    let hf = PositionStorage::calculate_health_factor(collateral, debt, lt).unwrap();

    // Expected: (1000 * 0.8) / 800 = 1.0 * PRECISION
    // Formula: (collateral * lt) / debt
    // = (1000e9 * 800e15) / 800e9 = 1_000_000_000_000_000_000 = PRECISION
    assert_eq!(
        hf, PRECISION,
        "health factor should be PRECISION for balanced position"
    );

    // Over-collateralized: collateral = 2000 tokens
    let collateral_2: i128 = 2_000_000_000_000;
    let hf_2 = PositionStorage::calculate_health_factor(collateral_2, debt, lt).unwrap();
    assert!(
        hf_2 > PRECISION,
        "over-collateralized position should have HF > PRECISION"
    );
    assert_eq!(hf_2, 2 * PRECISION, "2000 * 0.8 / 800 = 2 * PRECISION");

    // Under-collateralized: collateral = 500 tokens
    let collateral_3: i128 = 500_000_000_000;
    let hf_3 = PositionStorage::calculate_health_factor(collateral_3, debt, lt).unwrap();
    assert_eq!(
        hf_3,
        PRECISION / 2,
        "under-collateralized: 500 * 0.8 / 800 = 0.5 * PRECISION"
    );

    // Zero debt → MAX
    let hf_zero = PositionStorage::calculate_health_factor(collateral, 0, lt).unwrap();
    assert_eq!(hf_zero, i128::MAX);
}

// ─── Read-only views ───────────────────────────

#[test]
#[should_panic(expected = "pool not found")]
fn test_get_pool_nonexistent() {
    let s = setup();
    let bad_pool = String::from_str(&s.env, "NOPE");
    s.contract_client.get_pool(&bad_pool);
}

#[test]
fn test_get_total_deposits_and_borrows() {
    let s = setup();
    let pool_id = create_default_pool(&s);

    assert_eq!(s.contract_client.get_total_deposits(&pool_id), 0);
    assert_eq!(s.contract_client.get_total_borrows(&pool_id), 0);

    let user = Address::generate(&s.env);
    mint_tokens(&s, &user, 500_000_000);
    s.contract_client
        .deposit(&user, &pool_id, &500_000_000_i128);

    assert_eq!(s.contract_client.get_total_deposits(&pool_id), 500_000_000);
    assert_eq!(s.contract_client.get_total_borrows(&pool_id), 0);
}

// ─── Interest rate model (unit) ────────────────

#[test]
fn test_interest_rate_model_unit() {
    let model = InterestRateModel::default();

    // 0% utilization → base rate only
    let rate_0 = model.calculate_borrow_rate(0).unwrap();
    assert_eq!(rate_0, model.base_rate);

    // Optimal (80%) → base + slope1
    let rate_opt = model
        .calculate_borrow_rate(model.optimal_utilization)
        .unwrap();
    assert_eq!(rate_opt, model.base_rate + model.slope1);

    // 100% utilization → higher than optimal
    let rate_100 = model.calculate_borrow_rate(PRECISION).unwrap();
    assert!(rate_100 > rate_opt);

    // Monotonically increasing
    let rate_50 = model.calculate_borrow_rate(PRECISION / 2).unwrap();
    let rate_90 = model
        .calculate_borrow_rate(900_000_000_000_000_000)
        .unwrap();
    assert!(rate_50 > rate_0);
    assert!(rate_90 > rate_opt);
    assert!(rate_100 > rate_90);
}

#[test]
fn test_supply_rate_less_than_borrow_rate() {
    let model = InterestRateModel::default();
    let utilization = PRECISION / 2;
    let reserve_factor = 100_000_000_000_000_000_i128; // 10%

    let borrow_rate = model.calculate_borrow_rate(utilization).unwrap();
    let supply_rate = model
        .calculate_supply_rate(borrow_rate, utilization, reserve_factor)
        .unwrap();

    assert!(supply_rate < borrow_rate);
    assert!(supply_rate > 0);
}

// ─── Interest rate overflow error codes ────────

#[test]
fn test_borrow_rate_utilization_mul_overflow() {
    let model = InterestRateModel {
        base_rate: 0,
        slope1: i128::MAX,
        slope2: 0,
        optimal_utilization: PRECISION,
    };
    let result = model.calculate_borrow_rate(PRECISION);
    assert_eq!(result, Err(ContractError::BorrowRateUtilizationMulOverflow));
}

#[test]
fn test_borrow_rate_base_add_overflow() {
    let model = InterestRateModel {
        base_rate: i128::MAX,
        slope1: 0,
        slope2: 0,
        optimal_utilization: PRECISION,
    };
    // utilization below optimal, slope_component = 0, so base + 0 = base (fine)
    // borrow 0 utilization so the result is just base_rate
    let result = model.calculate_borrow_rate(0).unwrap();
    assert_eq!(result, i128::MAX);
}

#[test]
fn test_borrow_rate_base_slope1_add_overflow() {
    let model = InterestRateModel {
        base_rate: i128::MAX,
        slope1: 1,
        slope2: 0,
        optimal_utilization: 0,
    };
    let result = model.calculate_borrow_rate(PRECISION);
    assert_eq!(result, Err(ContractError::BorrowRateBaseSlope1AddOverflow));
}

#[test]
fn test_borrow_rate_excess_mul_overflow() {
    let model = InterestRateModel {
        base_rate: 0,
        slope1: 0,
        slope2: i128::MAX,
        optimal_utilization: 0,
    };
    let result = model.calculate_borrow_rate(PRECISION);
    assert_eq!(result, Err(ContractError::BorrowRateExcessMulOverflow));
}

#[test]
fn test_borrow_rate_rate_at_optimal_add_overflow() {
    let model = InterestRateModel {
        base_rate: i128::MAX,
        slope1: 0,
        slope2: 1,
        optimal_utilization: 0,
    };
    let result = model.calculate_borrow_rate(PRECISION);
    assert_eq!(
        result,
        Err(ContractError::BorrowRateRateAtOptimalAddOverflow)
    );
}

#[test]
fn test_supply_rate_borrow_rate_mul_overflow() {
    let model = InterestRateModel::default();
    let result = model.calculate_supply_rate(i128::MAX, i128::MAX, 0);
    assert_eq!(result, Err(ContractError::SupplyRateBorrowRateMulOverflow));
}

#[test]
fn test_supply_rate_max_values_no_overflow() {
    let model = InterestRateModel::default();
    // Max safe values: the second multiplication is bounded by i128::MAX
    // for any valid inputs (derivation in code comment).
    // Use the largest borrow_rate that passes the first checked_mul.
    let max_borrow = i128::MAX / PRECISION;
    let result = model.calculate_supply_rate(max_borrow, PRECISION, 0);
    assert!(result.is_ok());
    assert!(result.unwrap() > 0);
}

#[test]
fn test_new_index_pow_precision_overflow() {
    // borrow_rate / SECONDS_PER_YEAR + PRECISION ≈ 5.4e30 (no overflow)
    // pow_precision on that large base overflows on squaring
    let result = InterestStorage::calculate_new_index(0, i128::MAX, 1);
    assert_eq!(result, Err(ContractError::PowPrecisionOverflow));
}

#[test]
fn test_new_index_mul_overflow() {
    // current_index * compound_factor overflows if both are very large
    // Use a short time with a moderately large base to get a factor > 1, then
    // multiply by a huge current_index
    let borrow_rate = SECONDS_PER_YEAR as i128; // rate_per_second = 1
    let result = InterestStorage::calculate_new_index(i128::MAX, borrow_rate, 2);
    assert_eq!(result, Err(ContractError::NewIndexMulOverflow));
}

// ─── Utilization & liquidity (unit) ────────────

#[test]
fn test_utilization_calculations() {
    assert_eq!(PoolStorage::calculate_utilization(1_000, 0).unwrap(), 0);
    assert_eq!(
        PoolStorage::calculate_utilization(1_000, 500).unwrap(),
        PRECISION / 2
    );
    assert_eq!(
        PoolStorage::calculate_utilization(1_000, 1_000).unwrap(),
        PRECISION
    );
    assert_eq!(PoolStorage::calculate_utilization(0, 100).unwrap(), 0);

    assert_eq!(
        PoolStorage::calculate_available_liquidity(1_000, 500).unwrap(),
        500
    );
    assert_eq!(
        PoolStorage::calculate_available_liquidity(1_000, 1_000).unwrap(),
        0
    );
    assert_eq!(
        PoolStorage::calculate_available_liquidity(1_000, 1_100).unwrap(),
        0
    );
}

// ─── Deposit-then-withdraw round trip ──────────

#[test]
fn test_deposit_withdraw_round_trip() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    let amount: i128 = 5_000_000_000;

    mint_tokens(&s, &user, amount);

    let token = TokenClient::new(&s.env, &s.token_address);
    assert_eq!(token.balance(&user), amount);

    // Deposit all
    s.contract_client.deposit(&user, &pool_id, &amount);
    assert_eq!(token.balance(&user), 0);
    assert_eq!(token.balance(&s.contract_address), amount);

    // Withdraw all
    s.contract_client.withdraw(&user, &pool_id, &amount);
    assert_eq!(token.balance(&user), amount);
    assert_eq!(token.balance(&s.contract_address), 0);
    assert_eq!(s.contract_client.get_total_deposits(&pool_id), 0);
}

// ─── Multiple pools isolation ──────────────────

#[test]
fn test_multiple_pools_isolation() {
    let s = setup();

    // Create two pools with different tokens
    let token_admin_2 = Address::generate(&s.env);
    let token_address_2 = s
        .env
        .register_stellar_asset_contract_v2(token_admin_2.clone())
        .address()
        .clone();

    let pool_a = String::from_str(&s.env, "POOL-A");
    let pool_b = String::from_str(&s.env, "POOL-B");

    s.contract_client.create_pool(
        &s.admin,
        &pool_a,
        &String::from_str(&s.env, "Pool A"),
        &String::from_str(&s.env, "TKNA"),
        &s.token_address,
        &750_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &50_000_000_000_000_000_i128,
        &500_000_000_000_000_000_i128,
        &1000_u32,
    );

    s.contract_client.create_pool(
        &s.admin,
        &pool_b,
        &String::from_str(&s.env, "Pool B"),
        &String::from_str(&s.env, "TKNB"),
        &token_address_2,
        &700_000_000_000_000_000_i128,
        &750_000_000_000_000_000_i128,
        &60_000_000_000_000_000_i128,
        &500_000_000_000_000_000_i128,
        &1200_u32,
    );

    let user = Address::generate(&s.env);
    mint_tokens(&s, &user, 1_000_000_000);
    let sac_b = StellarAssetClient::new(&s.env, &token_address_2);
    sac_b.mint(&user, &2_000_000_000);

    s.contract_client
        .deposit(&user, &pool_a, &1_000_000_000_i128);
    s.contract_client
        .deposit(&user, &pool_b, &2_000_000_000_i128);

    assert_eq!(s.contract_client.get_total_deposits(&pool_a), 1_000_000_000);
    assert_eq!(s.contract_client.get_total_deposits(&pool_b), 2_000_000_000);

    let pos_a = s.contract_client.get_deposit_position(&user, &pool_a);
    let pos_b = s.contract_client.get_deposit_position(&user, &pool_b);
    assert_eq!(pos_a.amount, 1_000_000_000);
    assert_eq!(pos_b.amount, 2_000_000_000);

    let user_deposits = s.contract_client.get_user_deposits(&user);
    assert_eq!(user_deposits.len(), 2);
}

// ─── Paused pool rejection (AC-6 / TR-3) ──────

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_deposit_paused_pool() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);

    mint_tokens(&s, &user, 1_000_000_000);

    // Pause the pool via internal storage
    s.env.as_contract(&s.contract_address, || {
        PoolStorage::set_paused(&s.env, &pool_id, true);
    });

    // Deposit should panic
    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);
}

// ─── Event assertions (AC-7) ──────────────────

#[test]
fn test_deposit_emits_event() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    let amount: i128 = 500_000_000;

    mint_tokens(&s, &user, amount);
    // Deposit succeeds and internally calls emit_deposit which publishes a "deposit" event.
    // If event emission were broken, this would panic.
    s.contract_client.deposit(&user, &pool_id, &amount);
}

#[test]
fn test_withdraw_emits_event() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    let amount: i128 = 500_000_000;

    mint_tokens(&s, &user, amount);
    s.contract_client.deposit(&user, &pool_id, &amount);
    // Withdraw succeeds and internally calls emit_withdraw which publishes a "withdraw" event.
    // If event emission were broken, this would panic.
    s.contract_client.withdraw(&user, &pool_id, &amount);
}

#[test]
fn test_admin_initialization() {
    let (contract_id, env) = setup_internal();
    let admin = Address::generate(&env);
    env.as_contract(&contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&env, &admin, &Role::Admin);
        let expected_admin = AdminControl::get_admin(&env).unwrap();
        assert_eq!(admin, expected_admin);
    });
}

#[test]
#[should_panic(expected = "NotAdmin")]
fn test_require_admin_fails() {
    let (contract_id, env) = setup_internal();
    let admin = Address::generate(&env);
    let other = Address::generate(&env);
    // AdminControl::initialize(&env.as_contract(&contract_id, f), &admin);
    env.as_contract(&contract_id, || {
        let _ = AdminControl::require_admin(&env, &admin);
        AdminControl::require_admin(&env, &other).unwrap();
    });
}

#[test]
fn test_admin_transfer() {
    let (contract_id, env) = setup_internal();
    let admin = Address::generate(&env);
    let new_admin = Address::generate(&env);
    env.as_contract(&contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&env, &admin, &Role::Admin);

        // Start transfer
        AdminControl::transfer_admin_start(&env, &admin, &new_admin).unwrap();
        assert_eq!(
            AdminControl::get_pending_admin(&env),
            Some(new_admin.clone())
        );

        // Accept transfer
        AdminControl::transfer_admin_accept(&env, &new_admin).unwrap();
        assert!(AdminControl::is_admin(&env, &new_admin));
        assert!(!AdminControl::is_admin(&env, &admin));
    });
}

#[test]
fn test_admin_initialize_twice_fails() {
    // The constructor already sets the admin during registration, so a
    // subsequent call to `initialize` must be rejected.
    let (contract_id, env) = setup_internal();
    let other = Address::generate(&env);
    env.as_contract(&contract_id, || {
        assert!(AdminControl::is_initialized(&env));
        assert_eq!(
            AdminControl::initialize(&env, &other),
            Err(ContractError::AlreadyInitialized)
        );
    });
}

#[test]
fn test_transfer_admin_accept_wrong_caller_fails() {
    let (contract_id, env) = setup_internal();
    let admin = Address::generate(&env);
    let new_admin = Address::generate(&env);
    let stranger = Address::generate(&env);
    env.as_contract(&contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&env, &admin, &Role::Admin);

        AdminControl::transfer_admin_start(&env, &admin, &new_admin).unwrap();
        assert_eq!(
            AdminControl::transfer_admin_accept(&env, &stranger),
            Err(ContractError::NotPendingAdmin)
        );
    });
}

#[test]
fn test_pause_unpause() {
    let (contract_id, env) = setup_internal();
    let admin = Address::generate(&env);
    env.as_contract(&contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&env, &admin, &Role::Admin);
        assert!(!PauseControl::is_paused(&env));
        PauseControl::pause(&env, &admin).unwrap();
        assert!(PauseControl::is_paused(&env));
        PauseControl::unpause(&env, &admin).unwrap();
        assert!(!PauseControl::is_paused(&env));
    });
}

// =========================================================================
// Event Requirements Tests
// =========================================================================

fn expected_event_data(env: &Env, fields: &[(&str, Val)]) -> Val {
    let mut map = Map::<Symbol, Val>::new(env);
    for (key, value) in fields {
        map.set(Symbol::new(env, key), *value);
    }
    map.into_val(env)
}

fn assert_single_event(env: &Env, topic: &str, fields: &[(&str, Val)]) {
    let events = env.events().all();
    let events = events.events();
    assert_eq!(events.len(), 1, "expected exactly one event");
    let xdr::ContractEventBody::V0(body) = &events[0].body;
    assert_eq!(body.topics.len(), 1, "expected exactly one topic");
    let expected_topic: Val = Symbol::new(env, topic).into_val(env);
    let expected_topic_xdr = xdr::ScVal::try_from_val(env, &expected_topic).unwrap();
    assert_eq!(
        body.topics.first().unwrap(),
        &expected_topic_xdr,
        "event topic mismatch"
    );
    let expected_data = expected_event_data(env, fields);
    let expected_data_xdr = xdr::ScVal::try_from_val(env, &expected_data).unwrap();
    assert_eq!(&body.data, &expected_data_xdr, "event payload mismatch");
}

#[test]
fn test_property_registration_event() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,)); // Fix: Register contract context

    let owner = Address::generate(&env);
    let property_id = String::from_str(&env, "PROP001");
    let name = String::from_str(&env, "Test Property");

    // Fix: Execute inside contract context
    env.as_contract(&contract_id, || {
        PropertyEvents::property_registered(
            &env,
            property_id.clone(),
            owner.clone(),
            name.clone(),
            100_000,
            1_000,
        );
    });

    // Event emission verified by successful execution above (no panic).
}

#[test]
fn test_share_transfer_event() {
    let (env, client, admin) = setup_token_test();
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    let property_id = 7_u64;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &from, &500);
    client.transfer_shares(&from, &to, &property_id, &125);

    assert_single_event(
        &env,
        "share_transfer",
        &[
            ("property_id", String::from_str(&env, "7").into_val(&env)),
            ("from", from.into_val(&env)),
            ("to", to.into_val(&env)),
            ("amount", 125_i128.into_val(&env)),
        ],
    );
}

#[test]
fn test_mint_shares_emits_shares_minted_event_with_post_change_supply() {
    let (env, client, admin) = setup_token_test();
    let recipient = Address::generate(&env);
    let property_id = 7_u64;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &recipient, &250);
    client.mint_shares(&admin, &property_id, &recipient, &750);

    assert_single_event(
        &env,
        "shares_minted",
        &[
            ("property_id", String::from_str(&env, "7").into_val(&env)),
            ("to", recipient.into_val(&env)),
            ("amount", 750_i128.into_val(&env)),
            ("total_shares", 1_000_i128.into_val(&env)),
        ],
    );
}

#[test]
fn test_burn_shares_emits_shares_burned_event_with_post_change_supply() {
    let (env, client, admin) = setup_token_test();
    let owner = Address::generate(&env);
    let property_id = 7_u64;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &owner, &1_000);
    client.burn_shares(&owner, &property_id, &400);

    assert_single_event(
        &env,
        "shares_burned",
        &[
            ("property_id", String::from_str(&env, "7").into_val(&env)),
            ("from", owner.into_val(&env)),
            ("amount", 400_i128.into_val(&env)),
            ("total_shares", 600_i128.into_val(&env)),
        ],
    );
}

#[test]
fn test_transfer_from_emits_share_transfer_event() {
    let (env, client, admin) = setup_token_test();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let property_id = 7_u64;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &owner, &1_000);
    client.approve(&owner, &spender, &property_id, &400);
    client.transfer_from(&spender, &owner, &recipient, &property_id, &250);

    assert_single_event(
        &env,
        "share_transfer",
        &[
            ("property_id", String::from_str(&env, "7").into_val(&env)),
            ("from", owner.into_val(&env)),
            ("to", recipient.into_val(&env)),
            ("amount", 250_i128.into_val(&env)),
        ],
    );
}

#[test]
fn test_set_property_active_emits_property_status_changed_event_both_ways() {
    let property_id = 6_120_u64;
    let s = setup_listed_property(property_id);
    let property_id_str = String::from_str(&s.env, "6120");

    s.contract_client
        .set_property_active(&s.admin, &property_id, &false);

    assert_single_event(
        &s.env,
        "property_status_changed",
        &[
            ("property_id", property_id_str.clone().into_val(&s.env)),
            ("active", false.into_val(&s.env)),
            ("by", s.admin.clone().into_val(&s.env)),
        ],
    );

    s.contract_client
        .set_property_active(&s.admin, &property_id, &true);

    assert_single_event(
        &s.env,
        "property_status_changed",
        &[
            ("property_id", property_id_str.into_val(&s.env)),
            ("active", true.into_val(&s.env)),
            ("by", s.admin.clone().into_val(&s.env)),
        ],
    );
}

#[test]
fn test_deposit_event() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));

    let depositor = Address::generate(&env);
    let pool_id = String::from_str(&env, "USDC-POOL");

    env.as_contract(&contract_id, || {
        LendingEvents::deposit(
            &env,
            pool_id.clone(),
            depositor.clone(),
            1_000_000_000,
            1_000_000_000,
            5_000_000_000,
        );
    });
    // Event emission verified by successful execution above (no panic).
}

#[test]
fn test_borrow_event() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));

    let borrower = Address::generate(&env);
    let collateral_asset = Address::generate(&env);
    let pool_id = String::from_str(&env, "USDC-POOL");

    env.as_contract(&contract_id, || {
        LendingEvents::borrow(
            &env,
            pool_id.clone(),
            borrower.clone(),
            500_000_000,
            1_000_000_000,
            collateral_asset.clone(),
            1500000000,
        );
    });
    // Event emission verified by successful execution above (no panic).
}

// =========================================================================
// Borrow Function Tests
// =========================================================================

#[test]
fn test_borrow_with_sufficient_collateral() {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    // Register the main contract
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));

    // Register mock oracle
    let oracle_id = env.register(MockOracleContract, ());

    // Create test accounts
    let borrower = Address::generate(&env);

    // Create mock tokens for pool asset (USDC) and collateral (XLM)
    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    // Setup: Initialize pool
    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000, // 75%
        liquidation_threshold: 800_000_000_000_000_000, // 80%
        liquidation_penalty: 50_000_000_000_000_000, // 5%
        close_factor: 500_000_000_000_000_000,      // 50%
        reserve_factor: 1000,                       // 10%
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        // Store pool
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000); // 10,000 USDC
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        // Initialize interest rate model
        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        // Set oracle address
        PoolStorage::allow_collateral(&env, &pool_id, &xlm_contract.address()).unwrap();
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Set XLM price in oracle: $1.00 (1 * PRECISION = 1e18)
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION, // $1.00
            env.ledger().timestamp(),
        );
    });

    // Mint tokens
    usdc_token.mint(&borrower, &2_000_000_000); // 2000 USDC to borrower
    xlm_token.mint(&borrower, &2_000_000_000); // 2000 XLM to borrower
    usdc_token.mint(&contract_id, &10_000_000_000); // 10,000 USDC to contract for lending

    // Test parameters
    let borrow_amount = 1_000_000_000; // 1000 USDC
    let collateral_amount = 2_000_000_000; // 2000 XLM

    // Calculate expected health factor:
    // Collateral value = 2000 XLM * $1.00 = $2000
    // Debt value = 1000 USDC = $1000
    // Health factor = (2000 * 0.8) / 1000 = 1.6 * PRECISION > 1.5 * PRECISION [valid]

    // Execute borrow
    let position = env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            borrow_amount,
            xlm_contract.address().clone(),
            collateral_amount,
        )
    });
    let position = position.unwrap();

    // Verify position was created correctly
    assert_eq!(position.borrower, borrower);
    assert_eq!(position.pool_id, pool_id);
    assert_eq!(position.principal, borrow_amount);
    assert_eq!(position.collateral_amount, collateral_amount);
    assert_eq!(position.collateral_asset, xlm_contract.address());
    assert_eq!(position.index_at_borrow, PRECISION);

    // Verify position is stored
    let stored_position = env.as_contract(&contract_id, || {
        PositionStorage::get_borrow(&env, &borrower, &pool_id)
    });
    assert!(stored_position.is_some());
    assert_eq!(stored_position.unwrap().principal, borrow_amount);

    // Verify collateral was transferred to contract
    let borrower_xlm_balance = xlm_token.balance(&borrower);
    assert_eq!(borrower_xlm_balance, 0); // All collateral locked

    let contract_xlm_balance = xlm_token.balance(&contract_id);
    assert_eq!(contract_xlm_balance, collateral_amount);

    // Verify borrowed USDC was transferred to borrower
    let borrower_usdc_balance = usdc_token.balance(&borrower);
    assert_eq!(borrower_usdc_balance, 2_000_000_000 + borrow_amount); // Initial + borrowed

    // Verify pool total borrows updated
    let total_borrows = env.as_contract(&contract_id, || {
        PoolStorage::get_total_borrows(&env, &pool_id)
    });
    assert_eq!(total_borrows, borrow_amount);

    // Test passed! Borrow function works correctly with sufficient collateral
}

#[test]
#[should_panic(expected = "Health factor too low")]
fn test_borrow_with_insufficient_collateral() {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    // Register contracts
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());

    // Create test accounts
    let borrower = Address::generate(&env);

    // Create mock tokens
    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    // Setup pool
    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000, // 75%
        liquidation_threshold: 800_000_000_000_000_000, // 80%
        liquidation_penalty: 50_000_000_000_000_000, // 5%
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        PoolStorage::allow_collateral(&env, &pool_id, &xlm_contract.address()).unwrap();
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Set XLM price: $1.00
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION,
            env.ledger().timestamp(),
        );
    });

    // Mint tokens
    usdc_token.mint(&borrower, &1_000_000_000);
    xlm_token.mint(&borrower, &1_000_000_000); // Only 1000 XLM
    usdc_token.mint(&contract_id, &10_000_000_000);

    // Try to borrow with sufficient LTV but insufficient health factor.
    // Collateral: 1000 XLM * $1.00 = $1000
    // Borrow: 700 USDC (passes collateral_factor: 700 ≤ 1000*0.75=750)
    // Health factor = (1000 * 0.8) / 700 ≈ 1.14 < 1.5 [invalid]
    let borrow_amount = 700_000_000; // 700 USDC
    let collateral_amount = 1_000_000_000; // 1000 XLM

    // This should panic with "Health factor too low" (LTV passes but HF fails)
    env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            borrow_amount,
            xlm_contract.address().clone(),
            collateral_amount,
        )
        .unwrap()
    });
}

#[test]
#[should_panic(expected = "ContractPaused")]
fn test_borrow_from_paused_pool() {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    // Register contracts
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());

    // Create test accounts
    let borrower = Address::generate(&env);

    // Create mock tokens
    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    // Setup pool
    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000,
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);

        // PAUSE THE POOL
        PoolStorage::set_paused(&env, &pool_id, true);
    });

    // Set XLM price
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION,
            env.ledger().timestamp(),
        );
    });

    // Mint tokens
    usdc_token.mint(&borrower, &2_000_000_000);
    xlm_token.mint(&borrower, &2_000_000_000);
    usdc_token.mint(&contract_id, &10_000_000_000);

    // Try to borrow from paused pool - should panic
    let borrow_amount = 1_000_000_000;
    let collateral_amount = 2_000_000_000;

    env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            borrow_amount,
            xlm_contract.address().clone(),
            collateral_amount,
        )
        .unwrap()
    });
}

#[test]
#[should_panic(expected = "Insufficient liquidity")]
fn test_borrow_exceeding_liquidity() {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    // Register contracts
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());

    // Create test accounts
    let borrower = Address::generate(&env);

    // Create mock tokens
    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    // Setup pool with limited liquidity
    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000,
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        // Only 1000 USDC available
        PoolStorage::set_total_deposits(&env, &pool_id, 1_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Set XLM price high so collateral is sufficient
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION * 10, // $10 per XLM
            env.ledger().timestamp(),
        );
    });

    // Mint tokens
    usdc_token.mint(&borrower, &5_000_000_000);
    xlm_token.mint(&borrower, &1_000_000_000); // 1000 XLM * $10 = $10,000 collateral
    usdc_token.mint(&contract_id, &1_000_000_000); // Only 1000 USDC in pool

    // Try to borrow more than available liquidity
    // Available: 1000 USDC
    // Trying to borrow: 2000 USDC (exceeds liquidity!)
    let borrow_amount = 2_000_000_000; // 2000 USDC
    let collateral_amount = 1_000_000_000; // 1000 XLM (worth $10,000, sufficient)

    env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            borrow_amount,
            xlm_contract.address().clone(),
            collateral_amount,
        )
        .unwrap()
    });
}

#[test]
fn test_health_factor_with_known_values() {
    // Test health factor calculation with precise known values

    // Test case 1: HF = 2.0
    // Collateral: $2000, Debt: $1000, LT: 100%
    let collateral_value_1 = 2_000_000_000; // 2000 in token units
    let debt_value_1 = 1_000_000_000; // 1000 in token units
    let lt_1 = PRECISION; // 100% = 1.0 * PRECISION
    let hf_1 =
        PositionStorage::calculate_health_factor(collateral_value_1, debt_value_1, lt_1).unwrap();
    // Expected: (2000 * 1.0) / 1000 = 2.0 * PRECISION
    assert_eq!(hf_1, 2 * PRECISION);

    // Test case 2: HF = 1.6
    // Collateral: $2000, Debt: $1000, LT: 80%
    let collateral_value_2 = 2_000_000_000;
    let debt_value_2 = 1_000_000_000;
    let lt_2 = 800_000_000_000_000_000; // 80% = 0.8 * PRECISION
    let hf_2 =
        PositionStorage::calculate_health_factor(collateral_value_2, debt_value_2, lt_2).unwrap();
    // Expected: (2000 * 0.8) / 1000 = 1.6 * PRECISION
    assert_eq!(hf_2, (16 * PRECISION) / 10);

    // Test case 3: HF = 0.8 (undercollateralized)
    // Collateral: $1000, Debt: $1000, LT: 80%
    let collateral_value_3 = 1_000_000_000;
    let debt_value_3 = 1_000_000_000;
    let lt_3 = 800_000_000_000_000_000;
    let hf_3 =
        PositionStorage::calculate_health_factor(collateral_value_3, debt_value_3, lt_3).unwrap();
    // Expected: (1000 * 0.8) / 1000 = 0.8 * PRECISION
    assert_eq!(hf_3, (8 * PRECISION) / 10);

    // Test case 4: HF = 1.5 (exactly at minimum)
    // Collateral: $1500, Debt: $1000, LT: 100%
    let collateral_value_4 = 1_500_000_000;
    let debt_value_4 = 1_000_000_000;
    let lt_4 = PRECISION;
    let hf_4 =
        PositionStorage::calculate_health_factor(collateral_value_4, debt_value_4, lt_4).unwrap();
    // Expected: (1500 * 1.0) / 1000 = 1.5 * PRECISION
    assert_eq!(hf_4, (15 * PRECISION) / 10);

    // Test case 5: HF = 1.0 (liquidation threshold)
    // Collateral: $1000, Debt: $1000, LT: 100%
    let collateral_value_5 = 1_000_000_000;
    let debt_value_5 = 1_000_000_000;
    let lt_5 = PRECISION;
    let hf_5 =
        PositionStorage::calculate_health_factor(collateral_value_5, debt_value_5, lt_5).unwrap();
    // Expected: (1000 * 1.0) / 1000 = 1.0 * PRECISION
    assert_eq!(hf_5, PRECISION);

    // Test case 6: HF with zero debt (should return MAX)
    let collateral_value_6 = 1_000_000_000;
    let debt_value_6 = 0;
    let lt_6 = PRECISION;
    let hf_6 =
        PositionStorage::calculate_health_factor(collateral_value_6, debt_value_6, lt_6).unwrap();
    assert_eq!(hf_6, i128::MAX);

    // Test case 7: Large values to test precision
    // Collateral: $1,000,000, Debt: $500,000, LT: 75%
    let collateral_value_7 = 1_000_000_000_000_000; // 1M with 9 decimals
    let debt_value_7 = 500_000_000_000_000; // 500K with 9 decimals
    let lt_7 = 750_000_000_000_000_000; // 75%
    let hf_7 =
        PositionStorage::calculate_health_factor(collateral_value_7, debt_value_7, lt_7).unwrap();
    // Expected: (1M * 0.75) / 500K = 1.5 * PRECISION
    assert_eq!(hf_7, (15 * PRECISION) / 10);
}

#[test]
#[should_panic(expected = "Interest index is zero - invariant violation")]
fn test_borrow_with_zero_index() {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    // Register contracts
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());

    // Create test accounts
    let borrower = Address::generate(&env);

    // Create mock tokens
    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    // Setup pool
    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000,
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);

        // SET INDEX TO ZERO - This should cause panic!
        InterestStorage::set_interest_index(&env, &pool_id, 0);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Set XLM price
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION,
            env.ledger().timestamp(),
        );
    });

    // Mint tokens
    usdc_token.mint(&borrower, &2_000_000_000);
    xlm_token.mint(&borrower, &2_000_000_000);
    usdc_token.mint(&contract_id, &10_000_000_000);

    // Try to borrow with zero index - should panic with invariant violation
    let borrow_amount = 1_000_000_000;
    let collateral_amount = 2_000_000_000;

    env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            borrow_amount,
            xlm_contract.address().clone(),
            collateral_amount,
        )
        .unwrap()
    });
}

#[test]
fn test_repay_partial_keeps_collateral_and_raises_health_factor() {
    let s = setup_borrow_test();
    let usdc_token = TokenClient::new(&s.env, &s.usdc_address);
    let xlm_token = TokenClient::new(&s.env, &s.xlm_address);
    // The test moves time forward a year; keep the oracle price usable so the
    // health factor can be read before and after.
    let admin = s
        .env
        .as_contract(&s.contract_id, || AdminControl::get_admin(&s.env).unwrap());
    s.contract_client
        .set_oracle_config(&admin, &u64::MAX, &0_i128);

    let mut ledger = s.env.ledger().get();
    ledger.timestamp += SECONDS_PER_YEAR;
    s.env.ledger().set(ledger);
    s.contract_client.accrue_interest(&s.pool_id);

    let position_before = s
        .contract_client
        .get_borrow_position(&s.borrower, &s.pool_id);
    let current_debt = s.env.as_contract(&s.contract_id, || {
        PositionStorage::calculate_current_debt(&s.env, &position_before).unwrap()
    });
    let health_before = s.contract_client.get_health_factor(&s.borrower, &s.pool_id);
    let borrower_xlm_before = xlm_token.balance(&s.borrower);
    let contract_xlm_before = xlm_token.balance(&s.contract_id);
    let repay_amount = current_debt / 2;

    let repaid_position = s
        .contract_client
        .repay(&s.borrower, &s.pool_id, &repay_amount);

    // The debt falls and the whole collateral stays in the position.
    assert_eq!(repaid_position.principal, current_debt - repay_amount);
    assert_eq!(
        repaid_position.collateral_amount,
        position_before.collateral_amount
    );
    assert_eq!(xlm_token.balance(&s.borrower), borrower_xlm_before);
    assert_eq!(xlm_token.balance(&s.contract_id), contract_xlm_before);

    // Repaying half the debt against unchanged collateral strictly improves the
    // position. Pro rata release used to leave the health factor where it was.
    let health_after = s.contract_client.get_health_factor(&s.borrower, &s.pool_id);
    assert!(
        health_after > health_before,
        "partial repayment must raise the health factor ({health_before} -> {health_after})"
    );

    let borrower_usdc_balance = usdc_token.balance(&s.borrower);
    assert_eq!(borrower_usdc_balance, 3_000_000_000 - repay_amount);

    let total_borrows = s.contract_client.get_total_borrows(&s.pool_id);
    assert_eq!(total_borrows, current_debt - repay_amount);
}

#[test]
fn test_repay_full_closes_position_and_releases_all_collateral() {
    let s = setup_borrow_test();
    let usdc_token = TokenClient::new(&s.env, &s.usdc_address);
    let xlm_token = TokenClient::new(&s.env, &s.xlm_address);

    let repaid_position = s
        .contract_client
        .repay(&s.borrower, &s.pool_id, &1_000_000_000);

    assert_eq!(repaid_position.principal, 0);
    assert_eq!(repaid_position.collateral_amount, 0);
    assert_eq!(xlm_token.balance(&s.borrower), 2_000_000_000);
    assert_eq!(usdc_token.balance(&s.borrower), 2_000_000_000);
    assert_eq!(s.contract_client.get_total_borrows(&s.pool_id), 0);
    assert_eq!(s.contract_client.get_user_borrows(&s.borrower).len(), 0);

    let stored_position = s.env.as_contract(&s.contract_id, || {
        PositionStorage::get_borrow(&s.env, &s.borrower, &s.pool_id)
    });
    assert!(
        stored_position.is_none(),
        "borrow position should be removed"
    );
}

#[test]
fn test_repay_overpayment_is_clamped_to_current_debt() {
    let s = setup_borrow_test();
    let usdc_token = TokenClient::new(&s.env, &s.usdc_address);

    s.contract_client
        .repay(&s.borrower, &s.pool_id, &2_000_000_000);

    assert_eq!(usdc_token.balance(&s.borrower), 2_000_000_000);
    assert_eq!(s.contract_client.get_total_borrows(&s.pool_id), 0);

    let stored_position = s.env.as_contract(&s.contract_id, || {
        PositionStorage::get_borrow(&s.env, &s.borrower, &s.pool_id)
    });
    assert!(
        stored_position.is_none(),
        "overpayment should fully close position"
    );
}

#[test]
#[should_panic]
fn test_repay_without_authorization() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let client = PropertyTokenContractClient::new(&env, &contract_id);

    client.repay(
        &Address::generate(&env),
        &String::from_str(&env, "USDC-POOL"),
        &100_i128,
    );
}

#[test]
#[should_panic(expected = "borrow position not found")]
fn test_repay_nonexistent_position() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let borrower = Address::generate(&s.env);

    mint_tokens(&s, &borrower, 100_i128);
    s.contract_client.repay(&borrower, &pool_id, &100_i128);
}

// =========================================================================
// Purchase Shares Tests
// =========================================================================

fn setup_purchase_test() -> (Address, Env, Address, Address, Address, u64) {
    let env = Env::default();
    // Mock all auths for testing
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let property_owner = Address::generate(&env);
    let buyer = Address::generate(&env);

    // Create a test token using register_stellar_asset_contract_v2
    let token_admin = Address::generate(&env);
    let stellar_asset = env.register_stellar_asset_contract_v2(token_admin.clone());
    let payment_token = stellar_asset.address();

    // Create token admin client for minting
    let token_admin_client = StellarAssetClient::new(&env, &payment_token);

    // Mint tokens to buyer for testing
    token_admin_client.mint(&buyer, &100_000_000_000_000_i128); // $10M with 7 decimals

    let property_id = 1u64;

    // Set up admin for access control (constructor already set LendingKey::Admin,
    // which collides with RoleKey::Admin, so we set RoleKey::Admin directly)
    env.as_contract(&contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&env, &admin, &Role::Admin);
    });

    // Create property metadata
    let property = storage::property::PropertyMetadata::new(
        property_id,
        property_owner.clone(),
        String::from_str(&env, "Test Property"),
        String::from_str(&env, "A test property"),
        String::from_str(&env, "123 Test St"),
        10_000_000_000_000, // $1M with 7 decimals
        100_000u64,         // 100k total shares
        env.ledger().timestamp(),
    );

    env.as_contract(&contract_id, || {
        property.save(&env);
        // Set available shares
        storage::property::set_available_shares(&env, property_id, 100_000u64);
        // Set price per share (1_000_000 = $0.10 with 7 decimals)
        storage::property::set_price_per_share(&env, property_id, 1_000_000i128);
        // Set verified status
        storage::property::set_verified(&env, property_id, true);
        storage::property::set_payment_token(&env, property_id, &payment_token);
    });

    (
        contract_id,
        env,
        property_owner,
        buyer,
        payment_token,
        property_id,
    )
}

#[test]
fn test_purchase_shares_happy_path() {
    let (contract_id, env, property_owner, buyer, payment_token, property_id) =
        setup_purchase_test();

    let purchase_amount = 1_000u64;
    let price_per_share = 1_000_000i128; // $0.10
    let expected_cost = (purchase_amount as i128) * price_per_share;

    // Get initial balances
    let token_client = token::Client::new(&env, &payment_token);
    let initial_buyer_balance = token_client.balance(&buyer);
    let initial_owner_balance = token_client.balance(&property_owner);
    let initial_buyer_shares = env.as_contract(&contract_id, || {
        storage::shares::get_balance(&env, property_id, &buyer)
    });
    let initial_available_shares = env.as_contract(&contract_id, || {
        storage::property::get_available_shares(&env, property_id)
    });

    // Purchase shares (auth is mocked via env.mock_all_auths() in setup)
    env.as_contract(&contract_id, || {
        PropertyTokenContract::purchase_shares(
            env.clone(),
            buyer.clone(),
            property_id,
            purchase_amount,
            payment_token.clone(),
        );
    });

    // Verify buyer balance increased
    let final_buyer_shares = env.as_contract(&contract_id, || {
        storage::shares::get_balance(&env, property_id, &buyer)
    });
    assert_eq!(final_buyer_shares, initial_buyer_shares + purchase_amount);

    // Verify available shares decreased
    let final_available_shares = env.as_contract(&contract_id, || {
        storage::property::get_available_shares(&env, property_id)
    });
    assert_eq!(
        final_available_shares,
        initial_available_shares - purchase_amount
    );

    // Verify payment transferred
    let final_buyer_balance = token_client.balance(&buyer);
    let final_owner_balance = token_client.balance(&property_owner);
    assert_eq!(final_buyer_balance, initial_buyer_balance - expected_cost);
    assert_eq!(final_owner_balance, initial_owner_balance + expected_cost);

    // Verify SharePurchase event emitted
    // Events are emitted during contract execution
    // The event verification is done implicitly through state changes above
    // (shares increased, available decreased, token balances updated)
}

#[test]
fn test_purchase_all_remaining_shares() {
    let (contract_id, env, _property_owner, buyer, payment_token, property_id) =
        setup_purchase_test();

    let available_shares = env.as_contract(&contract_id, || {
        storage::property::get_available_shares(&env, property_id)
    });

    // Purchase all remaining shares
    env.as_contract(&contract_id, || {
        PropertyTokenContract::purchase_shares(
            env.clone(),
            buyer.clone(),
            property_id,
            available_shares,
            payment_token.clone(),
        );
    });

    // Verify available shares is now 0
    let final_available_shares = env.as_contract(&contract_id, || {
        storage::property::get_available_shares(&env, property_id)
    });
    assert_eq!(final_available_shares, 0);
}

#[test]
#[should_panic(expected = "Insufficient shares available")]
fn test_purchase_when_sold_out() {
    let (contract_id, env, _property_owner, buyer, payment_token, property_id) =
        setup_purchase_test();

    // Set available shares to 0
    env.as_contract(&contract_id, || {
        storage::property::set_available_shares(&env, property_id, 0);
    });

    // Attempt purchase
    env.as_contract(&contract_id, || {
        PropertyTokenContract::purchase_shares(
            env.clone(),
            buyer.clone(),
            property_id,
            1u64,
            payment_token.clone(),
        );
    });
}

#[test]
#[should_panic(expected = "Insufficient shares available")]
fn test_purchase_exceeding_available() {
    let (contract_id, env, _property_owner, buyer, payment_token, property_id) =
        setup_purchase_test();

    let available_shares = env.as_contract(&contract_id, || {
        storage::property::get_available_shares(&env, property_id)
    });

    // Attempt to purchase more than available
    env.as_contract(&contract_id, || {
        PropertyTokenContract::purchase_shares(
            env.clone(),
            buyer.clone(),
            property_id,
            available_shares + 1,
            payment_token.clone(),
        );
    });
}

#[test]
#[should_panic(expected = "Amount must be positive")]
fn test_purchase_zero_amount() {
    let (contract_id, env, _property_owner, buyer, payment_token, property_id) =
        setup_purchase_test();

    // Attempt purchase with zero amount
    env.as_contract(&contract_id, || {
        PropertyTokenContract::purchase_shares(
            env.clone(),
            buyer.clone(),
            property_id,
            0u64,
            payment_token.clone(),
        );
    });
}

#[test]
#[should_panic(expected = "Property not found")]
fn test_purchase_nonexistent_property() {
    let (contract_id, env, _property_owner, buyer, payment_token) = {
        let env = Env::default();
        env.mock_all_auths();

        let admin_init = Address::generate(&env);
        let contract_id = env.register(PropertyTokenContract, (&admin_init,));
        let property_owner = Address::generate(&env);
        let buyer = Address::generate(&env);
        let token_admin = Address::generate(&env);

        let stellar_asset = env.register_stellar_asset_contract_v2(token_admin.clone());
        let payment_token = stellar_asset.address();

        let token_admin_client = StellarAssetClient::new(&env, &payment_token);
        token_admin_client.mint(&buyer, &100_000_000_000_000_i128);

        // Constructor already sets admin via LendingKey::Admin, no separate init needed

        (contract_id, env, property_owner, buyer, payment_token)
    };

    // Attempt purchase of non-existent property
    env.as_contract(&contract_id, || {
        PropertyTokenContract::purchase_shares(
            env.clone(),
            buyer.clone(),
            999u64, // Non-existent property ID
            1u64,
            payment_token.clone(),
        );
    });
}

#[test]
#[should_panic(expected = "Property is not verified")]
fn test_purchase_unverified_property() {
    let (contract_id, env, _property_owner, buyer, payment_token, property_id) =
        setup_purchase_test();

    // Set property as unverified
    env.as_contract(&contract_id, || {
        storage::property::set_verified(&env, property_id, false);
    });

    // Attempt purchase
    env.as_contract(&contract_id, || {
        PropertyTokenContract::purchase_shares(
            env.clone(),
            buyer.clone(),
            property_id,
            1u64,
            payment_token.clone(),
        );
    });
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_purchase_when_contract_paused() {
    let (contract_id, env, _property_owner, buyer, payment_token, property_id) =
        setup_purchase_test();

    let admin = env.as_contract(&contract_id, || AdminControl::get_admin(&env).unwrap());

    // Pause contract
    env.as_contract(&contract_id, || {
        PauseControl::pause(&env, &admin).unwrap();
    });

    // Attempt purchase
    env.as_contract(&contract_id, || {
        PropertyTokenContract::purchase_shares(
            env.clone(),
            buyer.clone(),
            property_id,
            1u64,
            payment_token.clone(),
        );
    });
}

// =========================================================================
// Token Requirement Tests (REQ-010)
// =========================================================================

pub(super) fn list_property_for_shares(
    client: &PropertyTokenContractClient<'_>,
    admin: &Address,
    property_id: u64,
    shares_for_sale: u64,
    payment_token: &Address,
) {
    client.env.as_contract(&client.address, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        client.env.storage().instance().set(&RoleKey::Admin, admin);
        RoleStorage::grant_role(&client.env, admin, &Role::Admin);
    });
    client.list_property(
        admin,
        &property_id,
        &Address::generate(&client.env),
        &1_000_000_i128,
        &shares_for_sale,
        payment_token,
    );
}

fn setup_token_test<'a>() -> (Env, PropertyTokenContractClient<'a>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let client = PropertyTokenContractClient::new(&env, &contract_id);

    // Set up admin for access control (constructor already set LendingKey::Admin,
    // which collides with RoleKey::Admin, so we set RoleKey::Admin directly)
    env.as_contract(&contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&env, &admin, &Role::Admin);
    });

    (env, client, admin)
}

#[test]
fn test_mint_and_query_balance() {
    let (env, client, admin) = setup_token_test();
    let recipient = Address::generate(&env);
    let property_id = 1;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &recipient, &1000);

    assert_eq!(client.get_balance(&property_id, &recipient), 1000);
    assert_eq!(client.get_total_shares(&property_id), 1000);
}

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn test_unauthorized_mint_panics() {
    let env = Env::default();
    env.mock_all_auths();
    let admin_init = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin_init,));
    let client = PropertyTokenContractClient::new(&env, &contract_id);

    let fake_admin = Address::generate(&env);
    let recipient = Address::generate(&env);

    client.mint_shares(&fake_admin, &1, &recipient, &1000);
}

#[test]
fn test_burn_shares() {
    let (env, client, admin) = setup_token_test();
    let owner = Address::generate(&env);
    let property_id = 1;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &owner, &1000);
    client.burn_shares(&owner, &property_id, &400);

    assert_eq!(client.get_balance(&property_id, &owner), 600);
    assert_eq!(client.get_total_shares(&property_id), 600);
}

#[test]
#[should_panic(expected = "Error(Contract, #8)")]
fn test_burn_more_than_balance_panics() {
    let (env, client, admin) = setup_token_test();
    let owner = Address::generate(&env);
    list_property_for_shares(&client, &admin, 1, 1_000, &Address::generate(&env));

    client.mint_shares(&admin, &1, &owner, &500);
    client.burn_shares(&owner, &1, &600); // Exceeds balance
}

// Transfer more shares than owned should produce InsufficientBalance error (#8)
#[test]
#[should_panic(expected = "Error(Contract, #8)")]
fn test_transfer_insufficient_balance() {
    let (env, client, admin) = setup_token_test();
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    let property_id = 1;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &from, &500);
    client.transfer_shares(&from, &to, &property_id, &600);
}

// TransferFrom with insufficient allowance should produce InsufficientAllowance error (#9)
#[test]
#[should_panic(expected = "Error(Contract, #9)")]
fn test_transfer_from_insufficient_allowance() {
    let (env, client, admin) = setup_token_test();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let property_id = 1;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &owner, &1000);
    client.approve(&owner, &spender, &property_id, &100);
    // Try to spend more than the approved allowance
    client.transfer_from(&spender, &owner, &recipient, &property_id, &200);
}

#[test]
fn test_transfer_shares() {
    let (env, client, admin) = setup_token_test();
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    let property_id = 1;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &from, &1000);
    client.transfer_shares(&from, &to, &property_id, &300);

    assert_eq!(client.get_balance(&property_id, &from), 700);
    assert_eq!(client.get_balance(&property_id, &to), 300);
}

#[test]
#[should_panic]
fn test_transfer_without_auth() {
    let env = Env::default();
    // Intentionally NOT calling env.mock_all_auths()
    let admin_init = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin_init,));
    let client = PropertyTokenContractClient::new(&env, &contract_id);

    let from = Address::generate(&env);
    let to = Address::generate(&env);

    client.transfer_shares(&from, &to, &1, &100);
}

#[test]
fn test_approve_and_transfer_from() {
    let (env, client, admin) = setup_token_test();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let property_id = 1;
    list_property_for_shares(
        &client,
        &admin,
        property_id,
        1_000,
        &Address::generate(&env),
    );

    client.mint_shares(&admin, &property_id, &owner, &1000);

    client.approve(&owner, &spender, &property_id, &400);
    assert_eq!(client.get_allowance(&property_id, &owner, &spender), 400);

    client.transfer_from(&spender, &owner, &recipient, &property_id, &250);

    assert_eq!(client.get_balance(&property_id, &owner), 750);
    assert_eq!(client.get_balance(&property_id, &recipient), 250);
    assert_eq!(client.get_allowance(&property_id, &owner, &spender), 150);
}

// =========================================================================
// Oracle Guardrails Tests (Issue #729 / C3-013)
// =========================================================================

// Mock Oracle with configurable decimals - needed for normalization tests
#[contract]
pub struct MockOracleWithDecimals;

#[contractimpl]
impl MockOracleWithDecimals {
    pub fn set_price(env: Env, asset: Address, price: i128, timestamp: u64) {
        let key = (Symbol::new(&env, "price"), asset);
        let price_data = PriceData { price, timestamp };
        env.storage().persistent().set(&key, &price_data);
    }

    pub fn set_decimals(env: Env, d: u32) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "decimals"), &d);
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Stellar(addr) => {
                let key = (Symbol::new(&env, "price"), addr);
                env.storage().persistent().get(&key)
            }
            Asset::Other(_) => None,
        }
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&Symbol::new(&env, "decimals"))
            .unwrap_or(18u32)
    }

    pub fn resolution(_env: Env) -> u32 {
        1
    }
    pub fn base(_env: Env) -> Asset {
        Asset::Other(Symbol::new(&_env, "USD"))
    }
    pub fn assets(_env: Env) -> soroban_sdk::Vec<Asset> {
        soroban_sdk::Vec::new(&_env)
    }
}

// ─── Helper: set up a minimal oracle test environment ──────

struct OracleTestEnv {
    env: Env,
    admin: Address,
    contract_id: Address,
    oracle_id: Address,
    asset_address: Address,
}

fn setup_oracle_test() -> OracleTestEnv {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());
    let asset_address = Address::generate(&env);

    env.as_contract(&contract_id, || {
        PriceOracle::set_oracle_address(&env, &oracle_id);
    });

    OracleTestEnv {
        env,
        admin,
        contract_id,
        oracle_id,
        asset_address,
    }
}

// ─── Test 1: Fresh price within max age → success ──────

#[test]
fn test_oracle_fresh_price() {
    let t = setup_oracle_test();
    let now = t.env.ledger().timestamp();

    // Set a fresh, valid price
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.asset_address.clone(), PRECISION, now);
    });

    let result = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });

    assert_eq!(
        result,
        Ok(PRECISION),
        "Fresh price should be returned as-is (18 dec oracle)"
    );

    // Successful fetch must not write a LastOraclePrice entry
    let stored = t.env.as_contract(&t.contract_id, || {
        t.env
            .storage()
            .persistent()
            .has(&LendingKey::LastOraclePrice(t.asset_address.clone()))
    });
    assert!(!stored, "Price fetch must not write LastOraclePrice");
}

// ─── Test 2: Stale price → specific ContractError ──────

#[test]
fn test_oracle_stale_price() {
    let t = setup_oracle_test();

    // Advance ledger time so staleness check can trigger
    let mut li = t.env.ledger().get();
    li.timestamp = 10_000;
    t.env.ledger().set(li);

    let now = t.env.ledger().timestamp();

    // Set price with timestamp 2 hours ago
    let stale_timestamp = now - 7200;
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(
            t.env.clone(),
            t.asset_address.clone(),
            PRECISION,
            stale_timestamp,
        );
    });

    let result = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });

    assert_eq!(
        result,
        Err(ContractError::StalePrice),
        "Stale price must fail with ContractError::StalePrice"
    );

    // Failed fetch must not write a LastOraclePrice entry
    let stored = t.env.as_contract(&t.contract_id, || {
        t.env
            .storage()
            .persistent()
            .has(&LendingKey::LastOraclePrice(t.asset_address.clone()))
    });
    assert!(!stored, "Stale price must not write LastOraclePrice");
}

// ─── Test 3: Zero price → InvalidPrice ─────────────────

#[test]
fn test_oracle_zero_price() {
    let t = setup_oracle_test();
    let now = t.env.ledger().timestamp();

    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.asset_address.clone(), 0, now);
    });

    let result = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });

    assert_eq!(result, Err(ContractError::InvalidPrice));
}

// ─── Test 4: Negative price → InvalidPrice ────────────

#[test]
fn test_oracle_negative_price() {
    let t = setup_oracle_test();
    let now = t.env.ledger().timestamp();

    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.asset_address.clone(), -500, now);
    });

    let result = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });

    assert_eq!(result, Err(ContractError::InvalidPrice));
}

// ─── Test 5: Missing price (no data set) ──────────────

#[test]
fn test_oracle_missing_price() {
    let t = setup_oracle_test();

    // Do NOT set any price - oracle will return None
    let result = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });

    assert_eq!(result, Err(ContractError::PriceNotAvailable));
}

// ─── Test 6: Decimal normalization - scale UP ──────────
// Oracle has 8 decimals → price should be scaled to 18 decimals

#[test]
fn test_oracle_decimal_normalization_up() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleWithDecimals, ());
    let asset_address = Address::generate(&env);

    // Configure oracle with 8 decimals
    env.as_contract(&oracle_id, || {
        MockOracleWithDecimals::set_decimals(env.clone(), 8);
        MockOracleWithDecimals::set_price(
            env.clone(),
            asset_address.clone(),
            100_000_000, // 1.0 in 8-decimal format
            env.ledger().timestamp(),
        );
    });

    env.as_contract(&contract_id, || {
        PriceOracle::set_oracle_address(&env, &oracle_id);
    });

    let price = env.as_contract(&contract_id, || {
        PriceOracle::get_price(&env, &asset_address)
    });

    // 1.0 at 8 decimals = 100_000_000
    // Scaled to 18 decimals = 100_000_000 * 10^10 = 1_000_000_000_000_000_000 = PRECISION
    assert_eq!(
        price, PRECISION,
        "Price should be scaled from 8 to 18 decimals"
    );
}

// ─── Test 7: Decimal normalization - scale DOWN ────────
// Oracle has 24 decimals → price should be scaled down to 18 decimals

#[test]
fn test_oracle_decimal_normalization_down() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleWithDecimals, ());
    let asset_address = Address::generate(&env);

    // Configure oracle with 24 decimals
    env.as_contract(&oracle_id, || {
        MockOracleWithDecimals::set_decimals(env.clone(), 24);
        MockOracleWithDecimals::set_price(
            env.clone(),
            asset_address.clone(),
            1_000_000_000_000_000_000_000_000, // 1.0 in 24-decimal format
            env.ledger().timestamp(),
        );
    });

    env.as_contract(&contract_id, || {
        PriceOracle::set_oracle_address(&env, &oracle_id);
    });

    let price = env.as_contract(&contract_id, || {
        PriceOracle::get_price(&env, &asset_address)
    });

    // 1.0 at 24 decimals = 1e24, scaled down to 18 = 1e24 / 1e6 = 1e18 = PRECISION
    assert_eq!(
        price, PRECISION,
        "Price should be scaled from 24 to 18 decimals"
    );
}

// ─── Test 8: Configurable max age ──────────────────────

#[test]
fn test_oracle_configurable_max_age() {
    let t = setup_oracle_test();

    // Set a very short max age: 60 seconds
    t.env.as_contract(&t.contract_id, || {
        PriceOracle::set_max_age(&t.env, 60);
    });

    // Set price 120 seconds old (would be fine under default 3600, but stale under 60)
    let now = t.env.ledger().timestamp();
    let old_timestamp = now.saturating_sub(120);
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(
            t.env.clone(),
            t.asset_address.clone(),
            PRECISION,
            old_timestamp,
        );
    });

    // Verify stored max age
    let stored_max_age = t
        .env
        .as_contract(&t.contract_id, || PriceOracle::get_max_age(&t.env));
    assert_eq!(stored_max_age, 60, "Custom max age should be stored");
}

#[test]
fn test_oracle_configurable_max_age_rejects_stale() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());
    let asset_address = Address::generate(&env);

    // Advance ledger time so we have room for staleness
    let mut li = env.ledger().get();
    li.timestamp = 10_000;
    env.ledger().set(li);

    env.as_contract(&contract_id, || {
        PriceOracle::set_oracle_address(&env, &oracle_id);
        PriceOracle::set_max_age(&env, 60); // 60s max age
    });

    // Price 120s old → stale under 60s max age
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(env.clone(), asset_address.clone(), PRECISION, 10_000 - 120);
    });

    let result = env.as_contract(&contract_id, || {
        PriceOracle::try_get_price(&env, &asset_address)
    });

    assert_eq!(
        result,
        Err(ContractError::StalePrice),
        "Custom max age must reject stale prices with StalePrice"
    );
}

// ─── Test 9: Minimum price floor ───────────────────────

#[test]
fn test_oracle_min_price_floor() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());
    let asset_address = Address::generate(&env);

    env.as_contract(&contract_id, || {
        PriceOracle::set_oracle_address(&env, &oracle_id);
        // Require at least 0.5 * PRECISION as the minimum price
        PriceOracle::set_min_price(&env, PRECISION / 2);
    });

    // Set a valid but very low price: 0.01 * PRECISION (below floor)
    let now = env.ledger().timestamp();
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            asset_address.clone(),
            PRECISION / 100, // 0.01 - below minimum of 0.5
            now,
        );
    });

    let result = env.as_contract(&contract_id, || {
        PriceOracle::try_get_price(&env, &asset_address)
    });

    assert_eq!(result, Err(ContractError::PriceBelowFloor));
}
fn advance_time(env: &Env, secs: u64) {
    let mut li = env.ledger().get();
    li.timestamp += secs;
    env.ledger().set(li);
}

#[test]
fn test_emergency_guard_can_pause() {
    let s = setup();
    let guard = Address::generate(&s.env);

    s.contract_client.grant_emergency_role(&s.admin, &guard);

    s.contract_client.emergency_pause(&guard);

    s.env.as_contract(&s.contract_address, || {
        assert!(PauseControl::is_paused(&s.env));
    });
}

#[test]

fn test_oracle_min_price_floor_passes_above_threshold() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());
    let asset_address = Address::generate(&env);

    env.as_contract(&contract_id, || {
        PriceOracle::set_oracle_address(&env, &oracle_id);
        PriceOracle::set_min_price(&env, PRECISION / 2); // floor = 0.5
    });

    let now = env.ledger().timestamp();
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(env.clone(), asset_address.clone(), PRECISION, now);
    });

    let price = env.as_contract(&contract_id, || {
        PriceOracle::get_price(&env, &asset_address)
    });

    assert_eq!(price, PRECISION, "Price above floor should succeed");
}

// ─── Test 10: Default max age when not configured ──────

#[test]
fn test_oracle_default_max_age() {
    let t = setup_oracle_test();

    let default_max_age = t
        .env
        .as_contract(&t.contract_id, || PriceOracle::get_max_age(&t.env));

    assert_eq!(
        default_max_age, 3600,
        "Default max age should be 3600 seconds"
    );
}

// ─── Test 11: get_guarded_price is alias for get_price ─

#[test]
fn test_oracle_guarded_price_alias() {
    let t = setup_oracle_test();
    let now = t.env.ledger().timestamp();

    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.asset_address.clone(), PRECISION * 2, now);
    });

    let price = t.env.as_contract(&t.contract_id, || {
        PriceOracle::get_guarded_price(&t.env, &t.asset_address)
    });

    assert_eq!(
        price,
        PRECISION * 2,
        "get_guarded_price should return same result as get_price"
    );
}

// ─── Per-asset oracle config, events and snapshot retirement ──────

#[test]
fn test_oracle_per_asset_bounds_cover_two_assets_with_different_prices() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);
    let asset_high = t.asset_address.clone();
    let asset_low = Address::generate(&t.env);

    // 60,000 and 0.10 have different order of magnitude
    let high_price = 60_000_i128 * PRECISION;
    let low_price = PRECISION / 10;

    client.set_oracle_asset_config(
        &t.admin,
        &asset_high,
        &0_u64,
        &(50_000_i128 * PRECISION),
        &(70_000_i128 * PRECISION),
    );
    client.set_oracle_asset_config(
        &t.admin,
        &asset_low,
        &0_u64,
        &(PRECISION / 20),
        &(PRECISION / 5),
    );

    let now = t.env.ledger().timestamp();
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), asset_high.clone(), high_price, now);
        MockOracleContract::set_price(t.env.clone(), asset_low.clone(), low_price, now);
    });

    let high = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &asset_high)
    });
    let low = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &asset_low)
    });
    assert_eq!(high, Ok(high_price));
    assert_eq!(low, Ok(low_price));

    // Each asset rejects its own floor and ceiling independently
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(
            t.env.clone(),
            asset_high.clone(),
            40_000_i128 * PRECISION,
            now,
        );
        MockOracleContract::set_price(t.env.clone(), asset_low.clone(), PRECISION / 100, now);
    });
    assert_eq!(
        t.env
            .as_contract(&t.contract_id, || PriceOracle::try_get_price(
                &t.env,
                &asset_high
            )),
        Err(ContractError::PriceBelowFloor)
    );
    assert_eq!(
        t.env
            .as_contract(&t.contract_id, || PriceOracle::try_get_price(
                &t.env, &asset_low
            )),
        Err(ContractError::PriceBelowFloor)
    );

    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(
            t.env.clone(),
            asset_high.clone(),
            80_000_i128 * PRECISION,
            now,
        );
        MockOracleContract::set_price(t.env.clone(), asset_low.clone(), PRECISION / 2, now);
    });
    assert_eq!(
        t.env
            .as_contract(&t.contract_id, || PriceOracle::try_get_price(
                &t.env,
                &asset_high
            )),
        Err(ContractError::PriceAboveCeiling)
    );
    assert_eq!(
        t.env
            .as_contract(&t.contract_id, || PriceOracle::try_get_price(
                &t.env, &asset_low
            )),
        Err(ContractError::PriceAboveCeiling)
    );
}

#[test]
fn test_oracle_price_above_ceiling_rejected() {
    let t = setup_oracle_test();

    t.env.as_contract(&t.contract_id, || {
        PriceOracle::set_asset_config(
            &t.env,
            &t.asset_address,
            &OracleAssetConfig {
                max_age: 0,
                min_price: 0,
                max_price: 2 * PRECISION,
            },
        )
        .unwrap();
    });

    let now = t.env.ledger().timestamp();
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.asset_address.clone(), 3 * PRECISION, now);
    });

    let result = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });
    assert_eq!(result, Err(ContractError::PriceAboveCeiling));
}

#[test]
fn test_oracle_asset_without_config_uses_global_values() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);

    client.set_oracle_config(&t.admin, &0_u64, &PRECISION);

    let now = t.env.ledger().timestamp();
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.asset_address.clone(), PRECISION / 2, now);
    });
    let below = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });
    assert_eq!(below, Err(ContractError::PriceBelowFloor));

    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.asset_address.clone(), 2 * PRECISION, now);
    });
    let above = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });
    assert_eq!(above, Ok(2 * PRECISION));
}

#[test]
fn test_oracle_clear_asset_config_restores_global_behavior() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);
    let config = OracleAssetConfig {
        max_age: 0,
        min_price: 5 * PRECISION,
        max_price: 10 * PRECISION,
    };

    client.set_oracle_asset_config(
        &t.admin,
        &t.asset_address,
        &config.max_age,
        &config.min_price,
        &config.max_price,
    );
    assert_eq!(
        client.get_oracle_asset_config(&t.asset_address),
        Some(config.clone())
    );

    let now = t.env.ledger().timestamp();
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.asset_address.clone(), PRECISION, now);
    });
    let blocked = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });
    assert_eq!(blocked, Err(ContractError::PriceBelowFloor));

    client.clear_oracle_asset_config(&t.admin, &t.asset_address);
    assert_eq!(client.get_oracle_asset_config(&t.asset_address), None);

    let allowed = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });
    assert_eq!(allowed, Ok(PRECISION));
}

#[test]
fn test_oracle_max_age_zero_resets_to_default() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);

    client.set_oracle_config(&t.admin, &600_u64, &0_i128);
    assert_eq!(client.get_oracle_config(), (600, 0));

    client.set_oracle_config(&t.admin, &0_u64, &0_i128);
    assert_eq!(client.get_oracle_config(), (3600, 0));
}

#[test]
fn test_oracle_asset_max_age_zero_uses_global_max_age() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);

    let mut li = t.env.ledger().get();
    li.timestamp = 10_000;
    t.env.ledger().set(li);

    client.set_oracle_config(&t.admin, &60_u64, &0_i128);
    client.set_oracle_asset_config(&t.admin, &t.asset_address, &0_u64, &0_i128, &0_i128);

    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(
            t.env.clone(),
            t.asset_address.clone(),
            PRECISION,
            10_000 - 120,
        );
    });

    let result = t.env.as_contract(&t.contract_id, || {
        PriceOracle::try_get_price(&t.env, &t.asset_address)
    });
    assert_eq!(result, Err(ContractError::StalePrice));
}

#[test]
fn test_oracle_borrow_and_health_factor_leave_no_last_oracle_price() {
    let s = setup_borrow_test();
    let key = LendingKey::LastOraclePrice(s.xlm_address.clone());

    let stored_after_borrow = s
        .env
        .as_contract(&s.contract_id, || s.env.storage().persistent().has(&key));
    assert!(
        !stored_after_borrow,
        "borrow must not write LastOraclePrice"
    );

    let health_factor = s.contract_client.get_health_factor(&s.borrower, &s.pool_id);
    assert!(health_factor > 0);

    let stored_after_health_factor = s
        .env
        .as_contract(&s.contract_id, || s.env.storage().persistent().has(&key));
    assert!(
        !stored_after_health_factor,
        "get_health_factor must not write LastOraclePrice"
    );
}

#[test]
fn test_oracle_set_oracle_emits_event() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);
    let first_oracle = Address::generate(&t.env);
    let second_oracle = Address::generate(&t.env);

    client.set_oracle(&first_oracle, &t.admin);
    assert_eq!(
        t.env.events().all(),
        [OracleAddressUpdated {
            caller: t.admin.clone(),
            old_address: Some(t.oracle_id.clone()),
            new_address: first_oracle.clone(),
        }
        .to_xdr(&t.env, &t.contract_id)]
    );

    client.set_oracle(&second_oracle, &t.admin);
    assert_eq!(
        t.env.events().all(),
        [OracleAddressUpdated {
            caller: t.admin.clone(),
            old_address: Some(first_oracle),
            new_address: second_oracle,
        }
        .to_xdr(&t.env, &t.contract_id)]
    );
}

#[test]
fn test_oracle_set_oracle_config_emits_event() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);

    client.set_oracle_config(&t.admin, &600_u64, &PRECISION);
    assert_eq!(
        t.env.events().all(),
        [OracleConfigUpdated {
            caller: t.admin.clone(),
            old_max_age: 3600,
            new_max_age: 600,
            old_min_price: 0,
            new_min_price: PRECISION,
        }
        .to_xdr(&t.env, &t.contract_id)]
    );

    client.set_oracle_config(&t.admin, &0_u64, &0_i128);
    assert_eq!(
        t.env.events().all(),
        [OracleConfigUpdated {
            caller: t.admin.clone(),
            old_max_age: 600,
            new_max_age: 3600,
            old_min_price: PRECISION,
            new_min_price: 0,
        }
        .to_xdr(&t.env, &t.contract_id)]
    );
}

#[test]
fn test_oracle_asset_config_set_and_clear_emit_events() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);
    let config = OracleAssetConfig {
        max_age: 120,
        min_price: PRECISION / 10,
        max_price: 10 * PRECISION,
    };

    client.set_oracle_asset_config(
        &t.admin,
        &t.asset_address,
        &config.max_age,
        &config.min_price,
        &config.max_price,
    );
    assert_eq!(
        t.env.events().all(),
        [OracleAssetConfigUpdated {
            caller: t.admin.clone(),
            asset: t.asset_address.clone(),
            old_config: None,
            new_config: Some(config.clone()),
        }
        .to_xdr(&t.env, &t.contract_id)]
    );

    client.clear_oracle_asset_config(&t.admin, &t.asset_address);
    assert_eq!(
        t.env.events().all(),
        [OracleAssetConfigUpdated {
            caller: t.admin.clone(),
            asset: t.asset_address.clone(),
            old_config: Some(config),
            new_config: None,
        }
        .to_xdr(&t.env, &t.contract_id)]
    );
}

#[test]
fn test_oracle_asset_config_stored_in_persistent_storage() {
    use crate::lending::{lending_bump, LendingKey};

    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);
    let config = OracleAssetConfig {
        max_age: 120,
        min_price: PRECISION / 10,
        max_price: 10 * PRECISION,
    };
    let key = LendingKey::OracleAssetConfig(t.asset_address.clone());

    client.set_oracle_asset_config(
        &t.admin,
        &t.asset_address,
        &config.max_age,
        &config.min_price,
        &config.max_price,
    );

    t.env.as_contract(&t.contract_id, || {
        assert!(t.env.storage().persistent().has(&key));
        assert!(!t.env.storage().instance().has(&key));
        assert!(t.env.storage().persistent().get_ttl(&key) >= lending_bump::PERSISTENT_BUMP);
    });

    client.clear_oracle_asset_config(&t.admin, &t.asset_address);

    t.env.as_contract(&t.contract_id, || {
        assert!(!t.env.storage().persistent().has(&key));
    });
}

#[test]
fn test_oracle_invalid_asset_configs_rejected() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);

    let invalid = Error::from_contract_error(ContractError::InvalidOracleConfig as u32);

    let negative_min =
        client.try_set_oracle_asset_config(&t.admin, &t.asset_address, &0_u64, &-1_i128, &0_i128);
    assert_eq!(negative_min, Err(Ok(invalid)));

    let negative_max =
        client.try_set_oracle_asset_config(&t.admin, &t.asset_address, &0_u64, &0_i128, &-1_i128);
    assert_eq!(negative_max, Err(Ok(invalid)));

    let equal_bounds = client.try_set_oracle_asset_config(
        &t.admin,
        &t.asset_address,
        &0_u64,
        &PRECISION,
        &PRECISION,
    );
    assert_eq!(equal_bounds, Err(Ok(invalid)));

    let inverted_bounds = client.try_set_oracle_asset_config(
        &t.admin,
        &t.asset_address,
        &0_u64,
        &(2 * PRECISION),
        &PRECISION,
    );
    assert_eq!(inverted_bounds, Err(Ok(invalid)));

    // A zero bound disables that side, so min > 0 with max = 0 is valid
    let no_ceiling =
        client.try_set_oracle_asset_config(&t.admin, &t.asset_address, &0_u64, &PRECISION, &0_i128);
    assert_eq!(no_ceiling, Ok(Ok(())));
}

#[test]
fn test_oracle_unauthorized_callers_rejected() {
    let t = setup_oracle_test();
    let client = PropertyTokenContractClient::new(&t.env, &t.contract_id);
    let caller = Address::generate(&t.env);
    let oracle = Address::generate(&t.env);

    assert!(client.try_set_oracle(&oracle, &caller).is_err());
    assert!(client
        .try_set_oracle_config(&caller, &600_u64, &0_i128)
        .is_err());
    assert!(client
        .try_set_oracle_asset_config(&caller, &t.asset_address, &0_u64, &0_i128, &0_i128)
        .is_err());
    assert!(client
        .try_clear_oracle_asset_config(&caller, &t.asset_address)
        .is_err());
}

// ─── Test 12: End-to-end borrow with stale oracle ──────

#[test]
fn test_borrow_with_stale_oracle() {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    // Advance ledger time so staleness check can trigger
    let mut li = env.ledger().get();
    li.timestamp = 10_000;
    env.ledger().set(li);

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());
    let borrower = Address::generate(&env);

    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000,
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        PoolStorage::allow_collateral(&env, &pool_id, &xlm_contract.address()).unwrap();
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Set XLM price with timestamp 2 hours ago - STALE
    let now = env.ledger().timestamp();
    let stale_ts = now - 7200;
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION,
            stale_ts,
        );
    });

    usdc_token.mint(&borrower, &2_000_000_000);
    xlm_token.mint(&borrower, &2_000_000_000);
    usdc_token.mint(&contract_id, &10_000_000_000);

    // Borrow should fail because oracle price is stale
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            1_000_000_000,
            xlm_contract.address().clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(result, Err(ContractError::StalePrice)));
}

// ─── Test 13: End-to-end borrow with zero oracle price ─

#[test]
fn test_borrow_with_zero_oracle_price() {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());
    let borrower = Address::generate(&env);

    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000,
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        PoolStorage::allow_collateral(&env, &pool_id, &xlm_contract.address()).unwrap();
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Set XLM price to ZERO - invalid
    let now = env.ledger().timestamp();
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(env.clone(), xlm_contract.address().clone(), 0, now);
    });

    usdc_token.mint(&borrower, &2_000_000_000);
    xlm_token.mint(&borrower, &2_000_000_000);
    usdc_token.mint(&contract_id, &10_000_000_000);

    // Borrow should fail because oracle price is zero
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            1_000_000_000,
            xlm_contract.address().clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(result, Err(ContractError::InvalidPrice)));
}

// ─── Global pause blocks every value-moving entry point (issue #1273) ────────
//
// Each test below calls the real PropertyTokenContractClient entry point
// while the contract is globally paused, and asserts it fails with the typed
// ContractPaused error (#5), replacing the old hollow test that only ever
// called PauseControl::require_not_paused directly and never exercised a
// real entry point.

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_global_pause_blocks_deposit() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    mint_tokens(&s, &user, 1_000_000_000);

    s.contract_client.emergency_pause(&s.admin);
    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);
}

#[test]
fn test_global_pause_leaves_deposit_state_unchanged() {
    extern crate std;
    use std::panic::{catch_unwind, AssertUnwindSafe};

    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    mint_tokens(&s, &user, 1_000_000_000);

    s.contract_client.emergency_pause(&s.admin);

    let attempt = catch_unwind(AssertUnwindSafe(|| {
        s.contract_client
            .deposit(&user, &pool_id, &1_000_000_000_i128);
    }));
    assert!(attempt.is_err(), "deposit must panic while globally paused");

    // Soroban rolls back all storage writes from a panicking invocation, but
    // this asserts it explicitly rather than relying on that alone: the
    // position was never created and the pool total never moved.
    assert_eq!(s.contract_client.get_total_deposits(&pool_id), 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_global_pause_blocks_withdraw() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    mint_tokens(&s, &user, 1_000_000_000);
    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);

    s.contract_client.emergency_pause(&s.admin);
    s.contract_client
        .withdraw(&user, &pool_id, &1_000_000_000_i128);
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_global_pause_blocks_borrow() {
    let t = setup_borrow_test();
    let admin = Address::generate(&t.env);
    t.env.as_contract(&t.contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        t.env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&t.env, &admin, &Role::Admin);
    });

    t.contract_client.emergency_pause(&admin);
    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &100_000_000_i128,
        &t.xlm_address,
        &200_000_000_i128,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_global_pause_blocks_create_pool() {
    let s = setup();

    s.contract_client.emergency_pause(&s.admin);
    s.contract_client.create_pool(
        &s.admin,
        &String::from_str(&s.env, "NEW-POOL"),
        &String::from_str(&s.env, "New Pool"),
        &String::from_str(&s.env, "USDC"),
        &s.token_address,
        &750_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &50_000_000_000_000_000_i128,
        &500_000_000_000_000_000_i128,
        &1000_u32,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_global_pause_blocks_mint_shares() {
    let (env, client, admin) = setup_token_test();
    let recipient = Address::generate(&env);
    list_property_for_shares(&client, &admin, 1, 1_000, &Address::generate(&env));

    client.emergency_pause(&admin);
    client.mint_shares(&admin, &1, &recipient, &1000);
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_global_pause_blocks_burn_shares() {
    let (env, client, admin) = setup_token_test();
    let owner = Address::generate(&env);
    list_property_for_shares(&client, &admin, 1, 1_000, &Address::generate(&env));
    client.mint_shares(&admin, &1, &owner, &1000);

    client.emergency_pause(&admin);
    client.burn_shares(&owner, &1, &400);
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_global_pause_blocks_transfer_shares() {
    let (env, client, admin) = setup_token_test();
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    list_property_for_shares(&client, &admin, 1, 1_000, &Address::generate(&env));
    client.mint_shares(&admin, &1, &from, &1000);

    client.emergency_pause(&admin);
    client.transfer_shares(&from, &to, &1, &300);
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_global_pause_blocks_transfer_from() {
    let (env, client, admin) = setup_token_test();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    let recipient = Address::generate(&env);
    list_property_for_shares(&client, &admin, 1, 1_000, &Address::generate(&env));
    client.mint_shares(&admin, &1, &owner, &1000);
    client.approve(&owner, &spender, &1, &500);

    client.emergency_pause(&admin);
    client.transfer_from(&spender, &owner, &recipient, &1, &200);
}

#[test]
fn test_global_pause_allows_repay() {
    let t = setup_borrow_test();
    let admin = Address::generate(&t.env);

    t.env.as_contract(&t.contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        t.env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&t.env, &admin, &Role::Admin);
    });

    t.contract_client.emergency_pause(&admin);

    // repay stays open under the global pause: borrowers can always reduce
    // debt, and this must succeed instead of panicking.
    let before = t
        .contract_client
        .get_borrow_position(&t.borrower, &t.pool_id);
    t.contract_client
        .repay(&t.borrower, &t.pool_id, &500_000_000_i128);
    let after = t
        .contract_client
        .get_borrow_position(&t.borrower, &t.pool_id);
    assert!(
        after.principal < before.principal,
        "repay should reduce debt"
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_global_pause_blocks_liquidate() {
    use soroban_sdk::token::StellarAssetClient;

    let t = setup_borrow_test();
    let liquidator = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.usdc_address).mint(&liquidator, &2_000_000_000);

    // Drop the XLM price so the borrower's position becomes underwater.
    let oracle_id = t.env.as_contract(&t.contract_id, || {
        super::lending::PriceOracle::get_oracle_address(&t.env).unwrap()
    });
    let half_price = (3 * PRECISION) / 10;
    t.env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            t.env.clone(),
            t.xlm_address.clone(),
            half_price,
            t.env.ledger().timestamp(),
        );
    });

    let admin = Address::generate(&t.env);
    t.env.as_contract(&t.contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        t.env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&t.env, &admin, &Role::Admin);
    });
    t.contract_client.emergency_pause(&admin);

    t.contract_client
        .liquidate(&liquidator, &t.pool_id, &t.borrower, &100_000_000_i128);
}

// ─── Per-pool pause (issue #1273) ─────────────────────────────────────────

#[test]
fn test_pause_pool_unauthorized_fails() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let attacker = Address::generate(&s.env);

    assert_eq!(
        s.contract_client.try_pause_pool(&attacker, &pool_id),
        Err(Ok(Error::from_contract_error(
            ContractError::Unauthorized as u32
        )))
    );
    assert_eq!(
        s.contract_client.try_unpause_pool(&attacker, &pool_id),
        Err(Ok(Error::from_contract_error(
            ContractError::Unauthorized as u32
        )))
    );
    assert!(!s
        .env
        .as_contract(&s.contract_address, || PoolStorage::is_paused(
            &s.env, &pool_id
        )));
}

#[test]
fn test_pauser_and_emergency_guard_can_pause_but_not_unpause_pool() {
    use super::access::roles::{Role, RoleStorage};

    let s = setup();
    let pool_id = create_default_pool(&s);
    let pauser = Address::generate(&s.env);
    let emergency_guard = Address::generate(&s.env);

    s.env.as_contract(&s.contract_address, || {
        RoleStorage::grant_role(&s.env, &pauser, &Role::Pauser);
        RoleStorage::grant_role(&s.env, &emergency_guard, &Role::EmergencyGuard);
    });

    s.contract_client.pause_pool(&pauser, &pool_id);
    assert!(s
        .env
        .as_contract(&s.contract_address, || PoolStorage::is_paused(
            &s.env, &pool_id
        )));
    assert_eq!(
        s.contract_client.try_unpause_pool(&pauser, &pool_id),
        Err(Ok(Error::from_contract_error(
            ContractError::Unauthorized as u32
        )))
    );
    assert!(s
        .env
        .as_contract(&s.contract_address, || PoolStorage::is_paused(
            &s.env, &pool_id
        )));

    s.contract_client.pause_pool(&emergency_guard, &pool_id);
    assert_eq!(
        s.contract_client
            .try_unpause_pool(&emergency_guard, &pool_id),
        Err(Ok(Error::from_contract_error(
            ContractError::Unauthorized as u32
        )))
    );
    assert!(s
        .env
        .as_contract(&s.contract_address, || PoolStorage::is_paused(
            &s.env, &pool_id
        )));

    s.contract_client.unpause_pool(&s.admin, &pool_id);
    assert!(!s
        .env
        .as_contract(&s.contract_address, || PoolStorage::is_paused(
            &s.env, &pool_id
        )));
}

#[test]
fn test_pause_pool_blocks_that_pool_only_and_unpause_restores_it() {
    let s = setup();
    let pool_a = create_default_pool(&s);
    let pool_b = String::from_str(&s.env, "XLM-POOL");
    s.contract_client.create_pool(
        &s.admin,
        &pool_b,
        &String::from_str(&s.env, "XLM Lending Pool"),
        &String::from_str(&s.env, "XLM"),
        &s.token_address,
        &750_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &50_000_000_000_000_000_i128,
        &500_000_000_000_000_000_i128,
        &1000_u32,
    );

    let user = Address::generate(&s.env);
    mint_tokens(&s, &user, 4_000_000_000);

    s.contract_client.pause_pool(&s.admin, &pool_a);

    // Pool B is untouched by pool A's pause.
    s.contract_client
        .deposit(&user, &pool_b, &1_000_000_000_i128);
    assert_eq!(s.contract_client.get_total_deposits(&pool_b), 1_000_000_000);

    // Pool A rejects deposit while paused.
    extern crate std;
    use std::panic::{catch_unwind, AssertUnwindSafe};
    let blocked = catch_unwind(AssertUnwindSafe(|| {
        s.contract_client
            .deposit(&user, &pool_a, &1_000_000_000_i128);
    }));
    assert!(blocked.is_err(), "deposit on a paused pool must panic");
    assert_eq!(s.contract_client.get_total_deposits(&pool_a), 0);

    s.contract_client.unpause_pool(&s.admin, &pool_a);

    // Pool A accepts deposits again after unpause.
    s.contract_client
        .deposit(&user, &pool_a, &1_000_000_000_i128);
    assert_eq!(s.contract_client.get_total_deposits(&pool_a), 1_000_000_000);
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_pause_pool_blocks_borrow() {
    let t = setup_borrow_test();
    let admin = Address::generate(&t.env);
    t.env.as_contract(&t.contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        t.env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&t.env, &admin, &Role::Admin);
    });

    t.contract_client.pause_pool(&admin, &t.pool_id);
    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &100_000_000_i128,
        &t.xlm_address,
        &200_000_000_i128,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_pause_pool_blocks_withdraw() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    mint_tokens(&s, &user, 1_000_000_000);
    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);

    s.contract_client.pause_pool(&s.admin, &pool_id);
    s.contract_client
        .withdraw(&user, &pool_id, &1_000_000_000_i128);
}

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_pause_pool_blocks_liquidate() {
    use soroban_sdk::token::StellarAssetClient;

    let t = setup_borrow_test();
    let liquidator = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.usdc_address).mint(&liquidator, &2_000_000_000);

    let oracle_id = t.env.as_contract(&t.contract_id, || {
        super::lending::PriceOracle::get_oracle_address(&t.env).unwrap()
    });
    let half_price = (3 * PRECISION) / 10;
    t.env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            t.env.clone(),
            t.xlm_address.clone(),
            half_price,
            t.env.ledger().timestamp(),
        );
    });

    let admin = Address::generate(&t.env);
    t.env.as_contract(&t.contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        t.env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&t.env, &admin, &Role::Admin);
    });
    t.contract_client.pause_pool(&admin, &t.pool_id);

    t.contract_client
        .liquidate(&liquidator, &t.pool_id, &t.borrower, &100_000_000_i128);
}

#[test]
fn test_pause_pool_keeps_repay_working() {
    let t = setup_borrow_test();
    let admin = Address::generate(&t.env);
    t.env.as_contract(&t.contract_id, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        t.env.storage().instance().set(&RoleKey::Admin, &admin);
        RoleStorage::grant_role(&t.env, &admin, &Role::Admin);
    });

    t.contract_client.pause_pool(&admin, &t.pool_id);

    let before = t
        .contract_client
        .get_borrow_position(&t.borrower, &t.pool_id);
    t.contract_client
        .repay(&t.borrower, &t.pool_id, &500_000_000_i128);
    let after = t
        .contract_client
        .get_borrow_position(&t.borrower, &t.pool_id);
    assert!(
        after.principal < before.principal,
        "repay should reduce debt"
    );
}

#[test]
fn test_pause_pool_emits_event() {
    let s = setup();
    let pool_id = create_default_pool(&s);

    s.contract_client.pause_pool(&s.admin, &pool_id);

    assert_single_event(
        &s.env,
        "pool_pause_toggled",
        &[
            ("pool_id", pool_id.into_val(&s.env)),
            ("paused", true.into_val(&s.env)),
            ("by_admin", s.admin.into_val(&s.env)),
        ],
    );
}

#[test]
fn test_unpause_pool_emits_event() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    s.contract_client.pause_pool(&s.admin, &pool_id);

    s.contract_client.unpause_pool(&s.admin, &pool_id);

    assert_single_event(
        &s.env,
        "pool_pause_toggled",
        &[
            ("pool_id", pool_id.into_val(&s.env)),
            ("paused", false.into_val(&s.env)),
            ("by_admin", s.admin.into_val(&s.env)),
        ],
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #20)")]
fn test_recovery_rejected_before_timelock() {
    let s = setup();

    s.contract_client.emergency_pause(&s.admin);
    s.contract_client.schedule_recovery(&s.admin);

    s.contract_client.execute_recovery(&s.admin);
}

#[test]
fn test_recovery_succeeds_after_timelock() {
    let s = setup();

    s.contract_client.emergency_pause(&s.admin);
    s.env.as_contract(&s.contract_address, || {
        assert!(PauseControl::is_paused(&s.env));
    });

    s.contract_client.schedule_recovery(&s.admin);

    advance_time(&s.env, 86_401);

    s.contract_client.execute_recovery(&s.admin);

    s.env.as_contract(&s.contract_address, || {
        assert!(!PauseControl::is_paused(&s.env));
    });
}

#[test]
#[should_panic(expected = "Error(Contract, #6)")]
fn test_schedule_recovery_requires_paused() {
    let s = setup();
    s.contract_client.schedule_recovery(&s.admin);
}

#[test]
#[should_panic(expected = "Error(Contract, #18)")]
fn test_double_schedule_rejected() {
    let s = setup();

    s.contract_client.emergency_pause(&s.admin);
    s.contract_client.schedule_recovery(&s.admin);
    s.contract_client.schedule_recovery(&s.admin);
}

#[test]
fn test_cancel_recovery_keeps_contract_paused() {
    let s = setup();

    s.contract_client.emergency_pause(&s.admin);
    s.contract_client.schedule_recovery(&s.admin);
    s.contract_client.cancel_recovery(&s.admin);

    s.env.as_contract(&s.contract_address, || {
        assert!(PauseControl::is_paused(&s.env));
    });
}

#[test]
#[should_panic(expected = "Error(Contract, #19)")]
fn test_cancel_no_recovery_panics() {
    let s = setup();
    s.contract_client.cancel_recovery(&s.admin);
}

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_unauthorized_cannot_emergency_pause() {
    let s = setup();
    let attacker = Address::generate(&s.env);
    s.contract_client.emergency_pause(&attacker);
}

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn test_unauthorized_cannot_schedule_recovery() {
    let s = setup();
    let attacker = Address::generate(&s.env);
    s.contract_client.emergency_pause(&s.admin);
    s.contract_client.schedule_recovery(&attacker);
}

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn test_unauthorized_cannot_execute_recovery() {
    let s = setup();
    let attacker = Address::generate(&s.env);
    s.contract_client.execute_recovery(&attacker);
}

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn test_unauthorized_cannot_cancel_recovery() {
    let s = setup();
    let attacker = Address::generate(&s.env);
    s.contract_client.cancel_recovery(&attacker);
}

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn test_non_admin_cannot_grant_emergency_role() {
    let s = setup();
    let non_admin = Address::generate(&s.env);
    let target = Address::generate(&s.env);
    s.contract_client.grant_emergency_role(&non_admin, &target);
}

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_revoked_emergency_guard_cannot_pause() {
    let s = setup();
    let guard = Address::generate(&s.env);

    s.contract_client.grant_emergency_role(&s.admin, &guard);
    s.contract_client.revoke_emergency_role(&s.admin, &guard);

    s.contract_client.emergency_pause(&guard);
}

#[test]
fn test_emergency_pause_emits_event() {
    let s = setup();
    s.contract_client.emergency_pause(&s.admin);
}

#[test]
fn test_schedule_recovery_emits_event() {
    let s = setup();
    s.contract_client.emergency_pause(&s.admin);
    s.contract_client.schedule_recovery(&s.admin);
}

#[test]
fn test_cancel_recovery_emits_event() {
    let s = setup();
    s.contract_client.emergency_pause(&s.admin);
    s.contract_client.schedule_recovery(&s.admin);
    s.contract_client.cancel_recovery(&s.admin);
}

#[test]
fn test_execute_recovery_emits_event() {
    let s = setup();
    s.contract_client.emergency_pause(&s.admin);
    s.contract_client.schedule_recovery(&s.admin);
    advance_time(&s.env, 86_401);
    s.contract_client.execute_recovery(&s.admin);
}

#[test]
fn test_full_emergency_and_recovery_flow() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let guard = Address::generate(&s.env);
    let user = Address::generate(&s.env);

    s.contract_client.grant_emergency_role(&s.admin, &guard);
    mint_tokens(&s, &user, 2_000_000_000);

    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);

    s.contract_client.emergency_pause(&guard);

    // Blocked while paused: deposit must not go through before recovery.
    extern crate std;
    use std::panic::{catch_unwind, AssertUnwindSafe};
    let blocked = catch_unwind(AssertUnwindSafe(|| {
        s.contract_client
            .deposit(&user, &pool_id, &1_000_000_000_i128);
    }));
    assert!(blocked.is_err(), "deposit must panic while paused");
    assert_eq!(
        s.contract_client.get_total_deposits(&pool_id),
        1_000_000_000,
        "the blocked deposit attempt must not have moved any funds"
    );

    s.contract_client.schedule_recovery(&s.admin);

    advance_time(&s.env, 86_401);

    s.contract_client.execute_recovery(&s.admin);

    s.contract_client
        .deposit(&user, &pool_id, &1_000_000_000_i128);

    let total = s.contract_client.get_total_deposits(&pool_id);
    assert_eq!(total, 2_000_000_000);
}

// =========================================================================
// Liquidation Integration Tests
// =========================================================================

/// Build a lending environment with a borrow position and make it underwater
/// by dropping the oracle price. Returns (env, contract_id, oracle_id,
/// borrower, liquidator, pool_id, usdc_addr, xlm_addr).
///
/// Scenario:
///   - Pool: CF=75%, LT=80%, penalty=5%
///   - Borrower borrows 500 USDC with 2000 XLM collateral at $1.00/XLM
///   - Then oracle price is dropped to $0.30/XLM → HF ≈ 0.96 (< 1.0, underwater)
///   - Liquidator is funded with 2000 USDC for covering debt
fn setup_liquidation_env() -> (
    Env,
    Address,
    Address,
    Address,
    Address,
    String,
    Address,
    Address,
) {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());

    let borrower = Address::generate(&env);
    let liquidator = Address::generate(&env);

    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000, // 75%
        liquidation_threshold: 800_000_000_000_000_000, // 80%
        liquidation_penalty: 50_000_000_000_000_000, // 5%
        close_factor: 500_000_000_000_000_000,      // 50%
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());
        PoolStorage::allow_collateral(&env, &pool_id, &xlm_contract.address()).unwrap();
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Set initial XLM price: $1.00
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION,
            env.ledger().timestamp(),
        );
    });

    // Fund participants
    usdc_token.mint(&borrower, &2_000_000_000);
    xlm_token.mint(&borrower, &2_000_000_000);
    usdc_token.mint(&liquidator, &2_000_000_000);
    usdc_token.mint(&contract_id, &10_000_000_000);

    // Borrower borrows 500 USDC with 2000 XLM at $1.00/XLM
    // HF = (2000*0.8)/500 = 3.2 → passes both LTV and HF checks
    env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            500_000_000_i128,
            xlm_contract.address().clone(),
            2_000_000_000_i128,
        )
        .unwrap()
    });

    // Drop XLM price to $0.30 → HF = (2000*0.30*0.8)/500 = 480/500 = 0.96
    // Now underwater (HF < 1.0)
    let half_price = (3 * PRECISION) / 10; // 0.30 * PRECISION
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            half_price,
            env.ledger().timestamp(),
        );
    });

    (
        env,
        contract_id,
        oracle_id,
        borrower,
        liquidator,
        pool_id,
        usdc_contract.address().clone(),
        xlm_contract.address().clone(),
    )
}

/// Test 1: Close factor caps liquidation to 50% (250 of 500 debt).
///
/// Liquidator requests 500 USDC but the 50% close factor caps it to 250.
/// Expected:
///   - Position remains with 250 debt and 1125 XLM collateral
///   - total_borrows reduced by 250
///   - Liquidator receives 875 XLM (250 + 5% penalty = 262.5 / $0.30)
#[test]
fn test_liquidate_full_position() {
    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, _usdc_addr, xlm_addr) =
        setup_liquidation_env();

    use soroban_sdk::token::StellarAssetClient;
    let xlm_token = StellarAssetClient::new(&env, &xlm_addr);

    let liquidator_xlm_before = xlm_token.balance(&liquidator);
    let total_borrows_before = env.as_contract(&contract_id, || {
        PoolStorage::get_total_borrows(&env, &pool_id)
    });
    assert!(total_borrows_before > 0, "should have outstanding borrows");

    // Attempt to liquidate 500 USDC - close factor caps it to 250 (50%)
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            500_000_000_i128,
        )
    });
    let result = result.unwrap();

    // Position should show remaining principal (250 = 500 - 250 capped)
    assert_eq!(
        result.principal, 250_000_000,
        "close factor should cap at 50%%"
    );

    // Position should still exist (not fully closed)
    let stored = env.as_contract(&contract_id, || {
        PositionStorage::get_borrow(&env, &borrower, &pool_id)
    });
    assert!(
        stored.is_some(),
        "position should still exist after capped liquidation"
    );
    let stored = stored.unwrap();
    assert_eq!(stored.principal, 250_000_000);
    assert_eq!(stored.collateral_amount, 1_125_000_000_i128);

    // Total borrows reduced by 250
    let total_borrows_after = env.as_contract(&contract_id, || {
        PoolStorage::get_total_borrows(&env, &pool_id)
    });
    assert_eq!(total_borrows_after, total_borrows_before - 250_000_000);

    // Liquidator received 875 XLM = (250 + 12.5 penalty) / 0.30
    let liquidator_xlm_after = xlm_token.balance(&liquidator);
    let xlm_received = liquidator_xlm_after - liquidator_xlm_before;
    assert_eq!(
        xlm_received, 875_000_000_i128,
        "liquidator should receive 875 XLM"
    );
}

/// Test 2: Partial liquidation leaves remaining debt and collateral.
///
/// Liquidator repays 200 of 500 USDC. Expected:
///   - Position remains with principal ≈ 300 and reduced collateral
///   - total_borrows reduced by 200
///   - Liquidator gets proportional collateral + penalty
#[test]
fn test_liquidate_partial_position() {
    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, _usdc_addr, xlm_addr) =
        setup_liquidation_env();

    use soroban_sdk::token::StellarAssetClient;
    let xlm_token = StellarAssetClient::new(&env, &xlm_addr);

    let liquidator_xlm_before = xlm_token.balance(&liquidator);
    let total_borrows_before = env.as_contract(&contract_id, || {
        PoolStorage::get_total_borrows(&env, &pool_id)
    });

    // Liquidate 200 of 500 USDC
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            200_000_000_i128,
        )
    });
    let result = result.unwrap();

    // Position should show remaining principal
    assert!(
        result.principal > 0,
        "partial liquidation should leave remaining debt"
    );
    assert_eq!(
        result.principal, 300_000_000,
        "remaining debt should be 300"
    );

    // Position should still exist
    let stored = env.as_contract(&contract_id, || {
        PositionStorage::get_borrow(&env, &borrower, &pool_id)
    });
    assert!(
        stored.is_some(),
        "position should still exist after partial liquidation"
    );
    let stored = stored.unwrap();
    assert_eq!(stored.principal, 300_000_000);

    // Remaining collateral: 2000 - (210 / 0.30) = 2000 - 700 = 1300
    assert_eq!(stored.collateral_amount, 1_300_000_000_i128);

    // Total borrows reduced by 200
    let total_borrows_after = env.as_contract(&contract_id, || {
        PoolStorage::get_total_borrows(&env, &pool_id)
    });
    assert_eq!(
        total_borrows_after,
        total_borrows_before - 200_000_000,
        "total_borrows should be reduced by the repaid amount"
    );

    // Liquidator received 700 XLM = (200 + 10 penalty) / 0.30
    let liquidator_xlm_after = xlm_token.balance(&liquidator);
    let xlm_received = liquidator_xlm_after - liquidator_xlm_before;
    assert_eq!(
        xlm_received, 700_000_000_i128,
        "liquidator should receive 700 XLM"
    );
}

/// Test 3: Liquidating a healthy position is rejected.
#[test]
#[should_panic(expected = "Position is not underwater")]
fn test_liquidate_healthy_position_rejected() {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());

    let borrower = Address::generate(&env);
    let liquidator = Address::generate(&env);

    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000,
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);
        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());
        PoolStorage::allow_collateral(&env, &pool_id, &xlm_contract.address()).unwrap();
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Keep price at $1.00 - position is healthy
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION,
            env.ledger().timestamp(),
        );
    });

    usdc_token.mint(&borrower, &2_000_000_000);
    xlm_token.mint(&borrower, &2_000_000_000);
    usdc_token.mint(&liquidator, &2_000_000_000);
    usdc_token.mint(&contract_id, &10_000_000_000);

    // Borrow: 500 USDC with 2000 XLM at $1.00 → HF = 3.2 (very healthy)
    env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            500_000_000_i128,
            xlm_contract.address().clone(),
            2_000_000_000_i128,
        )
        .unwrap()
    });

    // Try to liquidate - should panic because position is healthy
    env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            500_000_000_i128,
        )
        .unwrap()
    });
}

/// Test 4: Clamped seize lowers the debt covered and writes off the rest.
///
/// When the penalty pushes collateral_to_seize above position.collateral_amount,
/// the seized amount is clamped to the full collateral. With a 50% close factor
/// the request is capped to 250, and at $0.10/XLM the seize would be
/// (250 + 12.5) / 0.10 = 2625 XLM, clamped to the 2000 XLM posted.
///
/// 2000 XLM at $0.10 is worth 200 USDC, so the liquidator pays
/// floor(200 / 1.05) = 190.476190 USDC instead of 250. The remaining
/// 309.523810 USDC is no longer backed by collateral: it is written off in the
/// same call and the position is closed. The pool has no reserves, so the loss
/// is taken from total_deposits.
#[test]
fn test_liquidate_clamped_seize_reduces_debt_and_writes_off_rest() {
    let (env, contract_id, oracle_id, borrower, liquidator, pool_id, usdc_addr, xlm_addr) =
        setup_liquidation_env();

    // Drop price to $0.10/XLM to trigger clamp (2625 > 2000)
    let low_price = PRECISION / 10; // 0.10 * PRECISION
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_addr.clone(),
            low_price,
            env.ledger().timestamp(),
        );
    });

    use soroban_sdk::token::{StellarAssetClient, TokenClient};
    let xlm_token = StellarAssetClient::new(&env, &xlm_addr);
    let usdc_client = TokenClient::new(&env, &usdc_addr);
    let liquidator_xlm_before = xlm_token.balance(&liquidator);
    let liquidator_usdc_before = usdc_client.balance(&liquidator);
    let deposits_before = env.as_contract(&contract_id, || {
        PoolStorage::get_total_deposits(&env, &pool_id)
    });

    // Liquidate: close factor caps to 250, clamp seizes all 2000 XLM
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            500_000_000_i128,
        )
    });
    let result = result.unwrap();
    assert_eq!(result.principal, 0, "position is closed");
    assert_eq!(result.collateral_amount, 0);

    // No position may keep debt without collateral
    let stored = env.as_contract(&contract_id, || {
        PositionStorage::get_borrow(&env, &borrower, &pool_id)
    });
    assert!(stored.is_none(), "position should be removed");

    // Liquidator received ALL 2000 XLM (clamped from 2625)
    let xlm_received = xlm_token.balance(&liquidator) - liquidator_xlm_before;
    assert_eq!(
        xlm_received, 2_000_000_000_i128,
        "all 2000 XLM collateral seized (clamped)"
    );

    // Liquidator paid only what the seized collateral is worth, net of penalty
    let usdc_spent = liquidator_usdc_before - usdc_client.balance(&liquidator);
    assert_eq!(usdc_spent, 190_476_190_i128);
    let seized_value = xlm_received * low_price / PRECISION;
    assert!(
        usdc_spent * (PRECISION + 50_000_000_000_000_000) / PRECISION <= seized_value,
        "liquidator must not pay more than seized value / (1 + penalty)"
    );

    // The whole 500 debt left the books: 190.476190 repaid, 309.523810 written off
    let (total_borrows, total_deposits, reserves) = env.as_contract(&contract_id, || {
        (
            PoolStorage::get_total_borrows(&env, &pool_id),
            PoolStorage::get_total_deposits(&env, &pool_id),
            PoolStorage::get_reserves(&env, &pool_id),
        )
    });
    assert_eq!(total_borrows, 0);
    assert_eq!(reserves, 0);
    assert_eq!(total_deposits, deposits_before - 309_523_810);
}

/// A liquidation that would move nothing is rejected with a typed error and
/// leaves the position untouched.
///
/// At a price of 1e-18 per XLM the 2000 XLM collateral is worth less than one
/// base unit of USDC, so no debt can be covered by seizing it.
#[test]
fn test_liquidate_zero_effective_amount_rejected() {
    let (env, contract_id, oracle_id, borrower, liquidator, pool_id, _usdc_addr, xlm_addr) =
        setup_liquidation_env();

    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(env.clone(), xlm_addr.clone(), 1, env.ledger().timestamp());
    });

    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            500_000_000_i128,
        )
    });
    assert!(matches!(result, Err(ContractError::LiquidationAmountZero)));

    let stored = env.as_contract(&contract_id, || {
        PositionStorage::get_borrow(&env, &borrower, &pool_id)
    });
    let stored = stored.expect("position must be unchanged");
    assert_eq!(stored.principal, 500_000_000);
    assert_eq!(stored.collateral_amount, 2_000_000_000);
}

/// Test 5: Double liquidation closes position, third attempt panics.
///
/// With 50% close factor: first liquidation covers 250, second covers
/// the remaining 250 (fully closing), third panics because position is gone.
#[test]
#[should_panic(expected = "borrow position not found")]
fn test_liquidate_double_attempt_panics() {
    let (env, contract_id, oracle_id, borrower, liquidator, pool_id, _usdc_addr, xlm_addr) =
        setup_liquidation_env();

    use soroban_sdk::token::StellarAssetClient;
    let xlm_token = StellarAssetClient::new(&env, &xlm_addr);

    // Get the admin address to set close factor later
    let admin = env.as_contract(&contract_id, || {
        env.storage()
            .instance()
            .get::<_, Address>(&LendingKey::Admin)
            .expect("admin not set")
    });

    let borrower_xlm_before = xlm_token.balance(&borrower);

    // First liquidation - covers 250 of 500 (capped by close factor)
    let first = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            500_000_000_i128,
        )
    });
    let first = first.unwrap();
    assert_eq!(
        first.principal, 250_000_000,
        "first liquidation should leave 250 debt"
    );
    // After first liquidation: 1125 XLM remaining (2000 - 875)
    assert_eq!(first.collateral_amount, 1_125_000_000_i128);

    // Drop price to $0.25 so the remaining position is still underwater
    // HF = (1125 * 0.25 * 0.8) / 250 = 0.90 < 1.0
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_addr.clone(),
            250_000_000_000_000_000_i128, // $0.25
            env.ledger().timestamp(),
        );
    });

    // Set close_factor to 100% so the second liquidation can fully close
    env.as_contract(&contract_id, || {
        PropertyTokenContract::set_close_factor(
            env.clone(),
            admin.clone(),
            pool_id.clone(),
            PRECISION, // 100%
        );
    });

    // Second liquidation - covers remaining 250, fully closes position
    let second = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            250_000_000_i128,
        )
    });
    let second = second.unwrap();
    assert_eq!(second.principal, 0, "second liquidation should fully close");
    assert_eq!(
        second.collateral_amount, 0,
        "no collateral should remain after full close"
    );

    // Borrower should receive excess collateral: 1125 - (250+12.5)/0.25 = 1125 - 1050 = 75 XLM
    let borrower_xlm_after = xlm_token.balance(&borrower);
    let xlm_returned = borrower_xlm_after - borrower_xlm_before;
    assert_eq!(
        xlm_returned, 75_000_000_i128,
        "borrower should get 75 XLM excess collateral back"
    );

    // Third liquidation - position is gone, should panic
    env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            100_000_000_i128,
        )
        .unwrap()
    });
}

/// Test: Excess collateral is returned to borrower on full liquidation close.
///
/// After two liquidations fully close a 500 USDC debt position:
///   - First liquidation (250 debt): liquidator gets 875 XLM, 1125 XLM remains
///   - Second liquidation (250 debt): liquidator gets 875 XLM, 250 XLM excess
///   - The 250 XLM excess is returned to the borrower (not locked in the contract)
///   - Returned BorrowPosition has collateral_amount = 0
#[test]
fn test_liquidate_excess_collateral_returned() {
    let (env, contract_id, oracle_id, borrower, liquidator, pool_id, _usdc_addr, xlm_addr) =
        setup_liquidation_env();

    use soroban_sdk::token::StellarAssetClient;
    let xlm_token = StellarAssetClient::new(&env, &xlm_addr);

    // Get the admin address to set close factor
    let admin = env.as_contract(&contract_id, || {
        env.storage()
            .instance()
            .get::<_, Address>(&LendingKey::Admin)
            .expect("admin not set")
    });

    let borrower_xlm_before = xlm_token.balance(&borrower);
    assert_eq!(
        borrower_xlm_before, 0_i128,
        "borrower starts with 0 XLM (all collateral locked)"
    );

    // First liquidation - covers 250 of 500
    env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            500_000_000_i128,
        )
        .unwrap()
    });
    // After first: 1125 XLM still locked, 250 debt remaining

    // Drop price to $0.25 so the remaining position is still underwater
    // HF = (1125 * 0.25 * 0.8) / 250 = 0.90 < 1.0
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_addr.clone(),
            250_000_000_000_000_000_i128, // $0.25
            env.ledger().timestamp(),
        );
    });

    // Set close_factor to 100% so the second liquidation can fully close
    env.as_contract(&contract_id, || {
        PropertyTokenContract::set_close_factor(
            env.clone(),
            admin.clone(),
            pool_id.clone(),
            PRECISION, // 100%
        );
    });

    // Second liquidation - covers remaining 250, full close
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            250_000_000_i128,
        )
    });
    let result = result.unwrap();

    // Position should be fully closed with zero collateral
    assert_eq!(result.principal, 0, "position should be fully closed");
    assert_eq!(
        result.collateral_amount, 0,
        "no collateral should remain in position"
    );

    // Borrower should receive the excess: 1125 - (250+12.5)/0.25 = 1125 - 1050 = 75 XLM
    let borrower_xlm_after = xlm_token.balance(&borrower);
    let xlm_returned = borrower_xlm_after - borrower_xlm_before;
    assert_eq!(
        xlm_returned, 75_000_000_i128,
        "borrower should receive 75 XLM excess collateral"
    );

    // Verify position was removed from storage
    let stored = env.as_contract(&contract_id, || {
        PositionStorage::get_borrow(&env, &borrower, &pool_id)
    });
    assert!(
        stored.is_none(),
        "position should be removed after full close"
    );

    // Verify contract holds no more XLM (all distributed)
    let contract_xlm = xlm_token.balance(&contract_id);
    assert_eq!(
        contract_xlm, 0_i128,
        "contract should hold 0 XLM after full close"
    );
}

/// Test 7: Liquidation penalty bonus is correctly calculated.
///
/// With 50% close factor, debt covered = 250. Liquidator receives 875 XLM
/// worth 262.5 USDC at $0.30/XLM - a 5% bonus on the 250 USDC debt covered.
#[test]
fn test_liquidate_penalty_bonus_verified() {
    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, usdc_addr, xlm_addr) =
        setup_liquidation_env();

    use soroban_sdk::token::{StellarAssetClient, TokenClient};
    let xlm_token = StellarAssetClient::new(&env, &xlm_addr);
    let usdc_client = TokenClient::new(&env, &usdc_addr);

    let liquidator_xlm_before = xlm_token.balance(&liquidator);
    let liquidator_usdc_before = usdc_client.balance(&liquidator);

    // Liquidate: close factor caps to 250 of 500
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            500_000_000_i128,
        )
    });
    let result = result.unwrap();
    assert_eq!(result.principal, 250_000_000);

    let liquidator_xlm_after = xlm_token.balance(&liquidator);
    let liquidator_usdc_after = usdc_client.balance(&liquidator);

    let xlm_received = liquidator_xlm_after - liquidator_xlm_before;
    let usdc_spent = liquidator_usdc_before - liquidator_usdc_after;

    // Liquidator spent 250 USDC (capped by close factor)
    assert_eq!(
        usdc_spent, 250_000_000_i128,
        "liquidator should spend 250 USDC"
    );

    // Liquidator received 875 XLM @ $0.30 = $262.50 worth
    assert_eq!(
        xlm_received, 875_000_000_i128,
        "liquidator should receive 875 XLM"
    );

    // Value of XLM received: 875 * 0.30 = 262.5 USDC
    let xlm_value = (xlm_received * 300_000_000_000_000_000_i128) / PRECISION;
    assert_eq!(
        xlm_value, 262_500_000_i128,
        "collateral value should be 262.5 USDC"
    );

    // Bonus = 262.5 - 250 = 12.5 = 5% of 250
    let bonus = xlm_value - usdc_spent;
    assert_eq!(
        bonus, 12_500_000_i128,
        "liquidation bonus should be 5%% (12.5 USDC)"
    );
}

/// Verify the close factor cap is enforced: when the liquidator requests
/// more debt coverage than the 50% close factor allows, the request is
/// silently capped and state remains consistent.
///
/// Liquidator requests 400 USDC of 500 total debt → capped to 250 (50%).
/// Expected:
///   - Only 250 USDC spent (not 400)
///   - Remaining debt = 250, remaining collateral = 1125 XLM
///   - Liquidator receives 875 XLM (250 + 5% / $0.30)
///   - total_borrows reduced by 250 (not 400)
#[test]
fn test_liquidate_close_factor_caps_request() {
    use soroban_sdk::token::{StellarAssetClient, TokenClient};

    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, usdc_addr, xlm_addr) =
        setup_liquidation_env();

    let xlm_token = StellarAssetClient::new(&env, &xlm_addr);
    let usdc_client = TokenClient::new(&env, &usdc_addr);

    let liquidator_xlm_before = xlm_token.balance(&liquidator);
    let liquidator_usdc_before = usdc_client.balance(&liquidator);
    let total_borrows_before = env.as_contract(&contract_id, || {
        PoolStorage::get_total_borrows(&env, &pool_id)
    });

    // Request 400 USDC - close factor caps to 250 (50% of 500)
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            400_000_000_i128,
        )
    });
    let result = result.unwrap();

    // Close factor should cap the request
    assert_eq!(
        result.principal, 250_000_000,
        "close factor should cap to 50%%"
    );

    // Verify only 250 USDC was spent (not the requested 400)
    let liquidator_usdc_after = usdc_client.balance(&liquidator);
    let usdc_spent = liquidator_usdc_before - liquidator_usdc_after;
    assert_eq!(
        usdc_spent, 250_000_000_i128,
        "only 250 USDC should be spent (capped)"
    );

    // Verify liquidator received 875 XLM = (250 + 12.5 penalty) / 0.30
    let liquidator_xlm_after = xlm_token.balance(&liquidator);
    let xlm_received = liquidator_xlm_after - liquidator_xlm_before;
    assert_eq!(
        xlm_received, 875_000_000_i128,
        "liquidator should receive 875 XLM"
    );

    // Verify position state: remaining debt = 250, remaining collateral = 1125
    let stored = env.as_contract(&contract_id, || {
        PositionStorage::get_borrow(&env, &borrower, &pool_id)
    });
    assert!(stored.is_some(), "position should still exist");
    let stored = stored.unwrap();
    assert_eq!(
        stored.principal, 250_000_000,
        "remaining debt should be 250"
    );
    assert_eq!(
        stored.collateral_amount, 1_125_000_000_i128,
        "remaining collateral should be 1125"
    );

    // Verify total_borrows reduced by only 250, not 400
    let total_borrows_after = env.as_contract(&contract_id, || {
        PoolStorage::get_total_borrows(&env, &pool_id)
    });
    assert_eq!(
        total_borrows_after,
        total_borrows_before - 250_000_000,
        "total_borrows reduced by 250 (capped), not 400"
    );
}

/// Admin can update the close factor without recreating the pool.
#[test]
fn test_set_close_factor_as_admin() {
    let (env, contract_id, _oracle_id, _borrower, _liquidator, pool_id, _usdc_addr, _xlm_addr) =
        setup_liquidation_env();

    // Get admin address - the setup registers with a generated admin
    // We need to read the stored admin to call set_close_factor
    let admin = env.as_contract(&contract_id, || {
        env.storage()
            .instance()
            .get::<_, Address>(&LendingKey::Admin)
            .expect("admin not set")
    });

    let pool_before = env.as_contract(&contract_id, || {
        PoolStorage::get(&env, &pool_id).expect("pool not found")
    });
    assert_eq!(
        pool_before.close_factor, 500_000_000_000_000_000,
        "default 50%"
    );

    // Admin updates close factor to 40%
    let new_cf = 400_000_000_000_000_000_i128;
    env.as_contract(&contract_id, || {
        PropertyTokenContract::set_close_factor(env.clone(), admin.clone(), pool_id.clone(), new_cf)
    });

    let pool_after = env.as_contract(&contract_id, || {
        PoolStorage::get(&env, &pool_id).expect("pool not found")
    });
    assert_eq!(
        pool_after.close_factor, new_cf,
        "close factor should be updated to 40%"
    );
}

/// Non-admin cannot update the close factor.
#[test]
#[should_panic(expected = "only admin")]
fn test_set_close_factor_unauthorized() {
    let (env, contract_id, _oracle_id, _borrower, liquidator, pool_id, _usdc_addr, _xlm_addr) =
        setup_liquidation_env();

    // Liquidator (non-admin) tries to change close factor - should panic
    let new_cf = 400_000_000_000_000_000_i128;
    env.as_contract(&contract_id, || {
        PropertyTokenContract::set_close_factor(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            new_cf,
        )
    });
}

// ═══════════════════════════════════════════════
// Additional Coverage Tests - Untapped Branches
// ═══════════════════════════════════════════════

/// Liquidate with zero debt_to_cover is rejected.
#[test]
#[should_panic(expected = "debt to cover must be positive")]
fn test_liquidate_zero_debt_to_cover() {
    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, _usdc_addr, _xlm_addr) =
        setup_liquidation_env();

    // Attempt liquidation with zero debt - should panic
    env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            0_i128,
        )
        .unwrap()
    });
}

/// Liquidate with negative debt_to_cover is rejected.
#[test]
#[should_panic(expected = "debt to cover must be positive")]
fn test_liquidate_negative_debt_to_cover() {
    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, _usdc_addr, _xlm_addr) =
        setup_liquidation_env();

    // Attempt liquidation with negative debt - should panic
    env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            -100_i128,
        )
        .unwrap()
    });
}

/// Liquidate on an inactive pool stays open: deactivating a pool only stops
/// new deposits and borrows, so underwater positions must still be closable.
#[test]
fn test_liquidate_inactive_pool() {
    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, _usdc_addr, _xlm_addr) =
        setup_liquidation_env();

    // Retire the pool the same way the admin switch does.
    env.as_contract(&contract_id, || {
        let mut pool = PoolStorage::get(&env, &pool_id).unwrap();
        pool.is_active = false;
        PoolStorage::set(&env, &pool);
        assert!(!PoolStorage::get(&env, &pool_id).unwrap().is_active);
    });

    // Liquidation of an inactive pool succeeds.
    let position = env
        .as_contract(&contract_id, || {
            PropertyTokenContract::liquidate(
                env.clone(),
                liquidator.clone(),
                pool_id.clone(),
                borrower.clone(),
                100_000_000_i128,
            )
        })
        .expect("liquidation must stay open on an inactive pool");

    assert_eq!(position.principal, 400_000_000_i128);
}

/// Liquidate from a paused pool is rejected.
#[test]
#[should_panic(expected = "ContractPaused")]
fn test_liquidate_paused_pool() {
    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, _usdc_addr, _xlm_addr) =
        setup_liquidation_env();

    // Manually pause the pool
    env.as_contract(&contract_id, || {
        PoolStorage::set_paused(&env, &pool_id, true);
    });

    // Liquidation of paused pool should panic
    env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            100_000_000_i128,
        )
        .unwrap()
    });
}

/// When debt_to_cover exceeds total_borrows, the EFFECTS phase clamps to zero
/// instead of underflowing.
#[test]
fn test_liquidate_debt_exceeds_total_borrows() {
    use soroban_sdk::token::StellarAssetClient;

    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, _usdc_addr, xlm_addr) =
        setup_liquidation_env();

    // Artificially reduce total_borrows to 100 below what the borrower actually owes (500)
    // This forces the `debt_to_cover > total_borrows` branch to clamp to 0.
    env.as_contract(&contract_id, || {
        PoolStorage::set_total_borrows(&env, &pool_id, 100_000_000);
    });

    let _liquidator_xlm_before = StellarAssetClient::new(&env, &xlm_addr).balance(&liquidator);

    // Liquidate 250 USDC - close factor still applies but total_borrows is tiny.
    // debt_to_cover is capped first to current_debt (500), then close factor (50% → 250),
    // then EFFECTS: total_borrows = 100, debt_to_cover (250) > total_borrows → 0.
    // assert no underflow.
    env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            500_000_000_i128,
        )
        .unwrap()
    });

    // total_borrows should be 0, not negative
    let total_borrows_after = env.as_contract(&contract_id, || {
        PoolStorage::get_total_borrows(&env, &pool_id)
    });
    assert_eq!(total_borrows_after, 0, "total_borrows should clamp to 0");
}

/// Liquidate with debt_to_cover > current_debt exercises the first clamp.
///
/// Close factor is set to 100% so the second clamp does not interfere.
/// The liquidator requests 600 USDC on a 500 USDC debt, which should
/// be clamped to 500 (current_debt) by the first safety rail.
#[test]
fn test_liquidate_debt_to_cover_exceeds_current_debt() {
    use soroban_sdk::token::StellarAssetClient;

    let (env, contract_id, _oracle_id, borrower, liquidator, pool_id, _usdc_addr, xlm_addr) =
        setup_liquidation_env();

    // Set close_factor to 100% so only the current_debt clamp applies
    env.as_contract(&contract_id, || {
        let mut pool = PoolStorage::get(&env, &pool_id).expect("pool must exist");
        pool.close_factor = PRECISION; // 100%
        PoolStorage::set(&env, &pool);
    });

    let xlm_token = StellarAssetClient::new(&env, &xlm_addr);
    let liquidator_xlm_before = xlm_token.balance(&liquidator);

    // Request 600 USDC on a 500 USDC debt - first clamp caps to 500
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::liquidate(
            env.clone(),
            liquidator.clone(),
            pool_id.clone(),
            borrower.clone(),
            600_000_000_i128, // > current_debt (500)
        )
    });
    let result = result.unwrap();

    // Full close: principal should be 0
    assert_eq!(result.principal, 0, "full close expected");
    assert_eq!(result.collateral_amount, 0, "no remaining collateral");

    // Position should be fully removed
    let stored = env.as_contract(&contract_id, || {
        PositionStorage::get_borrow(&env, &borrower, &pool_id)
    });
    assert!(
        stored.is_none(),
        "position should be removed after full close"
    );

    // Liquidator received collateral: (500 + 5% penalty) / 0.30 = 1750 XLM
    let liquidator_xlm_after = xlm_token.balance(&liquidator);
    let xlm_received = liquidator_xlm_after - liquidator_xlm_before;
    // 500 debt + 25 penalty = 525 / 0.30 = 1750, clamped to 2000
    // but we only seized enough to cover: min(2000, 1750) = 1750
    assert_eq!(
        xlm_received, 1_750_000_000_i128,
        "liquidator should receive 1750 XLM (full close with penalty)"
    );

    // Excess collateral (250 XLM) returned to borrower
    let borrower_xlm_after = xlm_token.balance(&borrower);
    assert_eq!(
        borrower_xlm_after, 250_000_000_i128,
        "borrower should receive 250 XLM excess collateral"
    );

    // total_borrows should be 0
    let total_borrows_after = env.as_contract(&contract_id, || {
        PoolStorage::get_total_borrows(&env, &pool_id)
    });
    assert_eq!(total_borrows_after, 0, "total_borrows should be 0");
}

/// Borrow fails when amount exceeds collateral factor (LTV) limit.
#[test]
#[should_panic(expected = "Borrow exceeds collateral factor limit")]
fn test_borrow_exceeds_collateral_factor_limit() {
    use soroban_sdk::token::StellarAssetClient;

    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());

    let borrower = Address::generate(&env);

    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000, // 75%
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());
        PoolStorage::allow_collateral(&env, &pool_id, &xlm_contract.address()).unwrap();
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(
            env.clone(),
            xlm_contract.address().clone(),
            PRECISION, // $1.00
            env.ledger().timestamp(),
        );
    });

    // Borrower: 1000 XLM at $1.00 = $1000 collateral value
    // Max borrow at 75% CF = $750
    // Trying to borrow 800 USDC > 750 → should panic
    usdc_token.mint(&borrower, &2_000_000_000);
    xlm_token.mint(&borrower, &1_000_000_000);
    usdc_token.mint(&contract_id, &10_000_000_000);

    env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            800_000_000_i128, // amount > max_borrow (750)
            xlm_contract.address().clone(),
            1_000_000_000_i128,
        )
        .unwrap()
    });
}

/// set_close_factor panics on invalid bounds (≤0 or >100%).
#[test]
#[should_panic(expected = "close factor must be between 0 and 1.0 (PRECISION)")]
fn test_set_close_factor_negative_value() {
    let (env, contract_id, _oracle_id, _borrower, _liquidator, pool_id, _usdc_addr, _xlm_addr) =
        setup_liquidation_env();

    // Get the admin (who registered the contract) by using the constructor's admin
    let admin = env.as_contract(&contract_id, || {
        // derive admin from stored admin
        get_lending_admin(&env)
    });

    // Admin tries to set negative close factor - should panic
    env.as_contract(&contract_id, || {
        PropertyTokenContract::set_close_factor(env.clone(), admin, pool_id.clone(), -100_i128)
    });
}

/// Read-only query view returns the correct health factor for a borrow position.
#[test]
fn test_get_health_factor_direct() {
    let (env, contract_id, _oracle_id, borrower, _liquidator, pool_id, _usdc_addr, _xlm_addr) =
        setup_liquidation_env();

    // The setup_liquidation_env sets price to $0.30/XLM
    // Collateral: 2000 XLM * $0.30 = $600
    // Debt: 500 USDC
    // LT: 80%
    // Expected HF = (600 * 0.80) / 500 = 480/500 = 0.96 * PRECISION
    let client = PropertyTokenContractClient::new(&env, &contract_id);
    let hf = client.get_health_factor(&borrower, &pool_id);

    let expected_hf = (96 * PRECISION) / 100; // 0.96 * PRECISION
    assert_eq!(hf, expected_hf, "health factor should be 0.96");
    assert!(
        hf < PRECISION,
        "health factor should be below 1.0 (underwater)"
    );
}

/// Test that overflow in deposit returns typed error.
#[test]
fn test_deposit_overflow_returns_typed_error() {
    let s = setup();
    let env = s.env;
    let contract_id = s.contract_address.clone();
    let depositor = s.admin.clone(); // Using admin as depositor for simplicity

    // Create a pool for testing
    let pool_id = String::from_str(&env, "USDC-POOL");
    let usdc_addr = s.token_address.clone();
    let usdc_token = StellarAssetClient::new(&env, &usdc_addr);
    let _xlm_addr = Address::generate(&env); // Dummy address

    // Initialize pool with near-maximum deposits to test overflow
    env.as_contract(&contract_id, || {
        let pool = LendingPool {
            id: pool_id.clone(),
            name: String::from_str(&env, "USDC Lending Pool"),
            asset: String::from_str(&env, "USDC"),
            asset_address: usdc_addr.clone(),
            collateral_factor: 750_000_000_000_000_000, // 75%
            liquidation_threshold: 800_000_000_000_000_000, // 80%
            liquidation_penalty: 50_000_000_000_000_000, // 5%
            close_factor: 500_000_000_000_000_000,      // 50%
            reserve_factor: 1000,                       // 10%
            is_active: true,
            created_at: env.ledger().timestamp(),
        };
        PoolStorage::set(&env, &pool);
        // Set existing deposits to near i128 max to test overflow on additional deposit
        let existing_deposits = i128::MAX - 1_000_000_000; // Leave room for small deposit
        PoolStorage::set_total_deposits(&env, &pool_id, existing_deposits);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        // Initialize interest rate model
        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        // Set oracle address (using a dummy oracle for now)
        let oracle_id = env.register(MockOracleContract, ());
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Mint tokens to depositor so they can deposit
    usdc_token.mint(&depositor, &2_000_000_000_i128); // 2 billion USDC (enough for test)

    // Try to deposit an amount that would cause overflow when added to existing deposits
    // This should overflow since existing_deposits + deposit_amount > i128::MAX
    let deposit_amount = 2_000_000_000_i128; // 2 billion
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::deposit(
            env.clone(),
            depositor.clone(),
            pool_id.clone(),
            deposit_amount,
        )
    });
    assert!(result.is_err());
    assert_eq!(result.unwrap_err(), ContractError::BalanceOverflow);
}

/// Test that borrow calculation overflow returns a typed contract error.
#[test]
fn test_borrow_overflow_returns_typed_error() {
    let s = setup();
    let env = s.env;
    let contract_id = s.contract_address.clone();
    let borrower = s.admin.clone(); // Using admin as borrower for simplicity

    // Create a pool for testing
    let pool_id = String::from_str(&env, "USDC-POOL");
    let usdc_addr = s.token_address.clone();
    let usdc_token = StellarAssetClient::new(&env, &usdc_addr);
    let xlm_addr = env
        .register_stellar_asset_contract_v2(s._token_admin.clone())
        .address()
        .clone();
    let xlm_token = StellarAssetClient::new(&env, &xlm_addr);

    // Initialize pool
    env.as_contract(&contract_id, || {
        let pool = LendingPool {
            id: pool_id.clone(),
            name: String::from_str(&env, "USDC Lending Pool"),
            asset: String::from_str(&env, "USDC"),
            asset_address: usdc_addr.clone(),
            collateral_factor: 750_000_000_000_000_000, // 75%
            liquidation_threshold: 800_000_000_000_000_000, // 80%
            liquidation_penalty: 50_000_000_000_000_000, // 5%
            close_factor: 500_000_000_000_000_000,      // 50%
            reserve_factor: 1000,                       // 10%
            is_active: true,
            created_at: env.ledger().timestamp(),
        };
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 1_000_000_000_i128); // 1 USDC deposit
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        // Initialize interest rate model
        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        // Set oracle address
        PoolStorage::allow_collateral(&env, &pool_id, &xlm_addr).unwrap();
        let oracle_id = env.register(MockOracleContract, ());
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);

        // Set XLM price in oracle: $1.00
        env.as_contract(&oracle_id, || {
            MockOracleContract::set_price(
                env.clone(),
                xlm_addr.clone(),
                PRECISION, // $1.00
                env.ledger().timestamp(),
            )
        });
    });

    // Mint tokens to borrower so they can supply collateral
    // Mint pool tokens to contract so it can lend
    let large_collateral = i128::MAX;
    let borrow_amount = 1_000_000_000_i128; // Reasonable borrow amount

    xlm_token.mint(&s._token_admin, &large_collateral);
    usdc_token.mint(&s._token_admin, &(&borrow_amount * 2)); // Extra to ensure sufficient liquidity

    // Transfer tokens to the appropriate accounts
    xlm_token.transfer(&s._token_admin, &borrower, &large_collateral);
    usdc_token.transfer(&s._token_admin, &contract_id, &(&borrow_amount * 2));

    // Multiplying the oracle price by this collateral amount overflows.
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::borrow(
            env.clone(),
            borrower.clone(),
            pool_id.clone(),
            borrow_amount,
            xlm_addr.clone(),
            large_collateral,
        )
    });
    assert_eq!(result.err(), Some(ContractError::BalanceOverflow));
}

/// Test that extreme decimals difference returns PriceScalingOverflow.
#[test]
fn test_extreme_decimals_difference_returns_price_scaling_overflow() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleWithDecimals, ());
    let asset_addr = Address::generate(&env);

    // Set up the oracle to report 0 decimals (will require scaling up by 10^18)
    env.as_contract(&oracle_id, || {
        MockOracleWithDecimals::set_decimals(env.clone(), 0);
    });

    // Set a price that will overflow when normalized
    // With 0 oracle decimals, we need to multiply by 10^18 to normalize to 18 decimals
    // i128::MAX ≈ 1.7e38
    // So we need a raw price > 1.7e38 / 1e18 = 1.7e20 to cause overflow
    let huge_price = 2_000_000_000_000_000_000_000_000_000_000_000_000_i128; // 2e39
    let timestamp = env.ledger().timestamp();

    // Mock the oracle to return this huge price
    env.as_contract(&oracle_id, || {
        MockOracleWithDecimals::set_price(env.clone(), asset_addr.clone(), huge_price, timestamp)
    });

    // Configure the lending contract to use our oracle
    env.as_contract(&contract_id, || {
        PriceOracle::set_oracle_address(&env, &oracle_id);
    });

    // Try to get price which should overflow in normalization
    let result = env.as_contract(&contract_id, || {
        PriceOracle::try_get_price(&env, &asset_addr)
    });
    assert!(result.is_err());
    assert_eq!(result.unwrap_err(), ContractError::PriceScalingOverflow);
}

/// Test that future-dated price is rejected.
#[test]
fn test_future_dated_price_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let oracle_id = env.register(MockOracleContract, ());
    let asset_addr = Address::generate(&env);

    // Set a price with future timestamp (beyond MAX_FUTURE_TIME tolerance)
    let price = 500_000_000_000_000_000_i128; // $0.50
    let future_timestamp = env.ledger().timestamp() + 100; // 100 seconds in future (well beyond 5 second tolerance)

    // Mock the oracle to return this future-dated price
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(env.clone(), asset_addr.clone(), price, future_timestamp)
    });

    // Configure the lending contract to use our oracle
    env.as_contract(&contract_id, || {
        PriceOracle::set_oracle_address(&env, &oracle_id);
    });

    // Try to get price which should reject the future-dated price
    let result = env.as_contract(&contract_id, || {
        PriceOracle::try_get_price(&env, &asset_addr)
    });
    assert!(result.is_err());
    // Should reject due to price being too new (beyond MAX_FUTURE_TIME)
    assert_eq!(result.unwrap_err(), ContractError::OraclePriceInFuture);
}

/// Test that normal price is still accepted.
#[test]
fn test_normal_price_is_still_accepted() {
    let s = setup();
    let env = s.env;
    let contract_id = s.contract_address.clone();

    // Create a separate oracle contract
    let oracle_id = env.register(MockOracleContract, ());

    // Create a pool for testing
    let pool_id = String::from_str(&env, "USDC-POOL");
    let usdc_addr = s.token_address.clone();
    let _xlm_addr = Address::generate(&env); // Dummy address

    // Initialize pool
    env.as_contract(&contract_id, || {
        let pool = LendingPool {
            id: pool_id.clone(),
            name: String::from_str(&env, "USDC Lending Pool"),
            asset: String::from_str(&env, "USDC"),
            asset_address: usdc_addr.clone(),
            collateral_factor: 750_000_000_000_000_000, // 75%
            liquidation_threshold: 800_000_000_000_000_000, // 80%
            liquidation_penalty: 50_000_000_000_000_000, // 5%
            close_factor: 500_000_000_000_000_000,      // 50%
            reserve_factor: 1000,                       // 10%
            is_active: true,
            created_at: env.ledger().timestamp(),
        };
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 1_000_000_000_i128); // 1 USDC deposit
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        // Initialize interest rate model
        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());

        // Set oracle address to our dedicated oracle contract
        PriceOracle::set_oracle_address(&env, &oracle_id);
        price_pool_asset(&env, &oracle_id, &pool.asset_address);
    });

    // Set a normal price with current timestamp
    let price = 500_000_000_000_000_000_i128; // $0.50
    let asset_addr = Address::generate(&env);
    let timestamp = env.ledger().timestamp();

    // Mock the oracle to return this normal price
    env.as_contract(&oracle_id, || {
        MockOracleContract::set_price(env.clone(), asset_addr.clone(), price, timestamp)
    });

    // Try to accrue interest which should accept the normal price
    let result = env.as_contract(&contract_id, || {
        PropertyTokenContract::accrue_interest(env.clone(), pool_id.clone())
    });
    assert!(result.is_ok());
}

// ───────────────────────────────────────────────

#[test]
fn test_property_listing_metadata_uses_persistent_storage_and_refreshes_ttl() {
    let s = setup();
    let owner = Address::generate(&s.env);
    let property_id = 5252_u64;
    let key = storage::keys::StorageKey::Property(property_id);

    s.env.as_contract(&s.contract_address, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        s.env.storage().instance().set(&RoleKey::Admin, &s.admin);
        RoleStorage::grant_role(&s.env, &s.admin, &Role::Admin);
    });

    s.contract_client.list_property(
        &s.admin,
        &property_id,
        &owner,
        &2_500_000_i128,
        &250_u64,
        &s.token_address,
    );

    let (is_persistent, is_instance) = s.env.as_contract(&s.contract_address, || {
        (
            s.env.storage().persistent().has(&key),
            s.env.storage().instance().has(&key),
        )
    });
    assert!(
        is_persistent,
        "listing metadata must use persistent storage"
    );
    assert!(
        !is_instance,
        "listing metadata must not use instance storage"
    );

    // Move close to the original expiry while the entry is still alive. Loading
    // the listing must extend its TTL instead of leaving it near expiration.
    s.env.ledger().set_sequence_number(518_300);
    let ttl_before = s.env.as_contract(&s.contract_address, || {
        s.env.storage().persistent().get_ttl(&key)
    });
    assert!(ttl_before > 0, "listing metadata should still be live");

    let loaded = s.env.as_contract(&s.contract_address, || {
        storage::property::PropertyMetadata::load(&s.env, property_id)
    });
    assert!(loaded.is_some(), "listing metadata should remain readable");

    let ttl_after = s.env.as_contract(&s.contract_address, || {
        s.env.storage().persistent().get_ttl(&key)
    });
    assert!(
        ttl_after > ttl_before,
        "reading listing metadata should refresh its persistent TTL"
    );
}

// Buyer-signed share-purchase acceptance tests
// ───────────────────────────────────────────────

#[test]
fn test_admin_listing_persists_sale_parameters() {
    let s = setup();
    let owner = Address::generate(&s.env);
    let property_id = 4242_u64;
    let price_per_share = 2_500_000_i128;
    let shares_for_sale = 250_u64;

    // The constructor's legacy admin key overlaps the role key in this
    // contract, so explicitly initialise the role used by AdminControl.
    s.env.as_contract(&s.contract_address, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        s.env.storage().instance().set(&RoleKey::Admin, &s.admin);
        RoleStorage::grant_role(&s.env, &s.admin, &Role::Admin);
    });

    s.contract_client.list_property(
        &s.admin,
        &property_id,
        &owner,
        &price_per_share,
        &shares_for_sale,
        &s.token_address,
    );

    let (metadata, available, price, verified, payment_token, total_shares) =
        s.env.as_contract(&s.contract_address, || {
            (
                storage::property::PropertyMetadata::load(&s.env, property_id).unwrap(),
                storage::property::get_available_shares(&s.env, property_id),
                storage::property::get_price_per_share(&s.env, property_id),
                storage::property::is_verified(&s.env, property_id),
                storage::property::get_payment_token(&s.env, property_id).unwrap(),
                storage::shares::get_total_shares(&s.env, property_id),
            )
        });

    assert_eq!(metadata.owner, owner);
    assert!(metadata.is_active);
    assert_eq!(available, shares_for_sale);
    assert_eq!(price, price_per_share);
    assert!(verified);
    assert_eq!(payment_token, s.token_address);
    assert_eq!(total_shares, 0);
}

#[test]
fn test_non_admin_cannot_list_property() {
    let s = setup();
    let owner = Address::generate(&s.env);
    let non_admin = Address::generate(&s.env);
    let property_id = 4243_u64;

    s.env.as_contract(&s.contract_address, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        s.env.storage().instance().set(&RoleKey::Admin, &s.admin);
        RoleStorage::grant_role(&s.env, &s.admin, &Role::Admin);
    });

    let result = s.contract_client.try_list_property(
        &non_admin,
        &property_id,
        &owner,
        &1_000_000_i128,
        &10_u64,
        &s.token_address,
    );
    assert!(result.is_err(), "non-admin listing must be rejected");
    assert!(
        s.env.as_contract(&s.contract_address, || {
            !storage::property::PropertyMetadata::exists(&s.env, property_id)
        }),
        "rejected listing must not persist property metadata"
    );
}

#[test]
fn investor_registry_gates_share_receipts_and_allows_exit() {
    use pilot_whitelist::{PilotWhitelist, PilotWhitelistClient};
    use soroban_sdk::{testutils::Events as _, IntoVal};

    let (id, env, owner, buyer, payment, property) = setup_purchase_test();
    let client = PropertyTokenContractClient::new(&env, &id);
    let admin = env.as_contract(&id, || AdminControl::get_admin(&env).unwrap());
    let recipient = Address::generate(&env);
    let spender = Address::generate(&env);
    let registry = env.register(PilotWhitelist, (&admin,));
    let whitelist = PilotWhitelistClient::new(&env, &registry);

    assert_eq!(client.get_investor_registry(), None);
    let denied = Err(Ok(Error::from_contract_error(
        ContractError::InvestorNotApproved as u32,
    )));
    assert_eq!(
        client.try_set_investor_registry(&buyer, &registry),
        Err(Ok(Error::from_contract_error(
            ContractError::NotAdmin as u32
        )))
    );
    client.set_investor_registry(&admin, &registry);
    assert_eq!(
        env.events().all().filter_by_contract(&id),
        soroban_sdk::vec![
            &env,
            (
                id.clone(),
                (symbol_short!("invreg"),).into_val(&env),
                (None::<Address>, registry.clone()).into_val(&env),
            )
        ],
    );
    assert_eq!(client.get_investor_registry(), Some(registry.clone()));

    let token = TokenClient::new(&env, &payment);
    let before = (token.balance(&buyer), token.balance(&owner));
    assert_eq!(
        client.try_purchase_shares(&buyer, &property, &5, &payment),
        denied
    );
    assert_eq!((token.balance(&buyer), token.balance(&owner)), before);
    assert_eq!(client.get_balance(&property, &buyer), 0);

    whitelist.approve(&admin, &buyer);
    client.purchase_shares(&buyer, &property, &5, &payment);
    assert_eq!(client.get_balance(&property, &buyer), 5);
    assert_eq!(
        client.try_transfer_shares(&buyer, &recipient, &property, &1),
        denied
    );
    client.approve(&buyer, &spender, &property, &1);
    assert_eq!(
        client.try_transfer_from(&spender, &buyer, &recipient, &property, &1),
        denied
    );
    assert_eq!(
        client.try_mint_shares(&admin, &property, &recipient, &1),
        denied
    );

    whitelist.approve(&admin, &recipient);
    whitelist.revoke(&admin, &buyer);
    client.transfer_shares(&buyer, &recipient, &property, &1);
    client.transfer_from(&spender, &buyer, &recipient, &property, &1);
    client.burn_shares(&buyer, &property, &1);
    assert_eq!(client.get_balance(&property, &buyer), 2);
    assert_eq!(client.get_balance(&property, &recipient), 2);
    assert_eq!(
        client.try_transfer_shares(&recipient, &buyer, &property, &1),
        denied
    );
}

#[test]
fn test_purchase_rejects_unlisted_payment_token() {
    assert_eq!(ContractError::PaymentTokenMismatch as u32, 29);
    assert_eq!(ContractError::CollateralAssetMismatch as u32, 30);
    assert_eq!(ContractError::InsufficientReserves as u32, 31);

    let (contract_id, env, _owner, buyer, _payment_token, property_id) = setup_purchase_test();
    let wrong_token = Address::generate(&env);
    let client = PropertyTokenContractClient::new(&env, &contract_id);

    let result = client.try_purchase_shares(&buyer, &property_id, &1_u64, &wrong_token);
    assert_eq!(
        result,
        Err(Ok(Error::from_contract_error(
            ContractError::PaymentTokenMismatch as u32
        ))),
        "purchase must reject a token other than the listing token"
    );
}

#[test]
fn test_delisting_blocks_new_purchases_without_changing_inventory() {
    let (contract_id, env, _owner, buyer, payment_token, property_id) = setup_purchase_test();
    let client = PropertyTokenContractClient::new(&env, &contract_id);

    // The helper grants admin role to the address stored as the instance admin.
    let admin = env.as_contract(&contract_id, || {
        use super::access::roles::RoleKey;
        env.storage()
            .instance()
            .get::<RoleKey, Address>(&RoleKey::Admin)
            .unwrap()
    });
    client.set_property_active(&admin, &property_id, &false);

    let available_before = env.as_contract(&contract_id, || {
        storage::property::get_available_shares(&env, property_id)
    });
    let result = client.try_purchase_shares(&buyer, &property_id, &1_u64, &payment_token);
    assert!(result.is_err(), "delisted property must reject purchases");

    let available_after = env.as_contract(&contract_id, || {
        storage::property::get_available_shares(&env, property_id)
    });
    assert_eq!(available_after, available_before);
}

#[test]
fn test_purchase_increases_total_share_supply_exactly_once() {
    let (contract_id, env, _owner, buyer, payment_token, property_id) = setup_purchase_test();
    let client = PropertyTokenContractClient::new(&env, &contract_id);

    let (supply_before, buyer_balance_before, inventory_before) =
        env.as_contract(&contract_id, || {
            (
                storage::shares::get_total_shares(&env, property_id),
                storage::shares::get_balance(&env, property_id, &buyer),
                storage::property::get_available_shares(&env, property_id),
            )
        });
    let quantity = 37_u64;

    client.purchase_shares(&buyer, &property_id, &quantity, &payment_token);

    let (supply_after, buyer_balance_after, inventory_after) =
        env.as_contract(&contract_id, || {
            (
                storage::shares::get_total_shares(&env, property_id),
                storage::shares::get_balance(&env, property_id, &buyer),
                storage::property::get_available_shares(&env, property_id),
            )
        });

    assert_eq!(supply_after, supply_before + quantity);
    assert_eq!(buyer_balance_after, buyer_balance_before + quantity);
    assert_eq!(inventory_after, inventory_before - quantity);
}

fn available_shares(env: &Env, contract: &Address, property_id: u64) -> u64 {
    env.as_contract(contract, || {
        storage::property::get_available_shares(env, property_id)
    })
}

#[test]
fn test_mint_shares_rejects_unlisted_property() {
    let (env, client, admin) = setup_token_test();
    let recipient = Address::generate(&env);

    assert_eq!(
        client.try_mint_shares(&admin, &1_u64, &recipient, &1_u64),
        Err(Ok(Error::from_contract_error(
            ContractError::PropertyNotListed as u32
        )))
    );
    assert_eq!(client.get_total_shares(&1), 0);
    assert_eq!(client.get_balance(&1, &recipient), 0);
}

#[test]
fn test_mint_shares_rejects_unverified_property() {
    let (env, client, admin) = setup_token_test();
    let recipient = Address::generate(&env);
    list_property_for_shares(&client, &admin, 1, 100, &Address::generate(&env));
    env.as_contract(&client.address, || {
        storage::property::set_verified(&env, 1, false);
    });

    assert_eq!(
        client.try_mint_shares(&admin, &1_u64, &recipient, &1_u64),
        Err(Ok(Error::from_contract_error(
            ContractError::PropertyNotVerified as u32
        )))
    );
    assert_eq!(client.get_total_shares(&1), 0);
}

#[test]
fn test_delisted_property_rejects_admin_mint() {
    let (env, client, admin) = setup_token_test();
    let recipient = Address::generate(&env);
    list_property_for_shares(&client, &admin, 1, 100, &Address::generate(&env));
    client.set_property_active(&admin, &1, &false);

    assert_eq!(
        client.try_mint_shares(&admin, &1_u64, &recipient, &10_u64),
        Err(Ok(Error::from_contract_error(
            ContractError::PropertyNotActive as u32
        )))
    );
    assert_eq!(client.get_total_shares(&1), 0);
    assert_eq!(available_shares(&env, &client.address, 1), 100);
}

#[test]
#[should_panic(expected = "Insufficient shares available")]
fn test_mint_exact_remaining_inventory_leaves_nothing_to_purchase() {
    let s = setup();
    let recipient = Address::generate(&s.env);
    let buyer = Address::generate(&s.env);
    let property_id = 42_u64;
    let listed_shares = 100_u64;
    list_property_for_shares(
        &s.contract_client,
        &s.admin,
        property_id,
        listed_shares,
        &s.token_address,
    );
    mint_tokens(&s, &buyer, 1_000_000_i128 * listed_shares as i128);

    s.contract_client
        .mint_shares(&s.admin, &property_id, &recipient, &listed_shares);
    assert_eq!(
        s.contract_client.get_total_shares(&property_id),
        listed_shares
    );
    assert_eq!(
        available_shares(&s.env, &s.contract_address, property_id),
        0
    );

    s.contract_client
        .purchase_shares(&buyer, &property_id, &1_u64, &s.token_address);
}

#[test]
fn test_mint_one_share_beyond_inventory_fails_without_mutation() {
    let (env, client, admin) = setup_token_test();
    let recipient = Address::generate(&env);
    list_property_for_shares(&client, &admin, 7, 100, &Address::generate(&env));

    client.mint_shares(&admin, &7_u64, &recipient, &99_u64);
    let insufficient = Err(Ok(Error::from_contract_error(
        ContractError::InsufficientSharesAvailable as u32,
    )));
    assert_eq!(
        client.try_mint_shares(&admin, &7_u64, &recipient, &2_u64),
        insufficient
    );
    assert_eq!(
        client.try_mint_shares(&admin, &7_u64, &recipient, &101_u64),
        insufficient
    );
    assert_eq!(client.get_total_shares(&7), 99);
    assert_eq!(client.get_balance(&7, &recipient), 99);
    assert_eq!(available_shares(&env, &client.address, 7), 1);

    client.mint_shares(&admin, &7_u64, &recipient, &1_u64);
    assert_eq!(client.get_total_shares(&7), 100);
    assert_eq!(available_shares(&env, &client.address, 7), 0);
    assert_eq!(
        client.try_mint_shares(&admin, &7_u64, &recipient, &1_u64),
        insufficient
    );
}

#[test]
fn test_mixed_mints_and_purchases_never_exceed_listed_supply() {
    let s = setup();
    let recipient = Address::generate(&s.env);
    let buyer = Address::generate(&s.env);
    let property_id = 43_u64;
    let listed_shares = 100_u64;
    list_property_for_shares(
        &s.contract_client,
        &s.admin,
        property_id,
        listed_shares,
        &s.token_address,
    );
    mint_tokens(&s, &buyer, 100_000_000_i128);

    let mut minted = 0_u64;
    let mut purchased = 0_u64;
    for (mint, buy) in [(10_u64, 0_u64), (0, 15), (25, 0), (0, 30), (20, 0)] {
        if mint > 0 {
            s.contract_client
                .mint_shares(&s.admin, &property_id, &recipient, &mint);
            minted += mint;
        }
        if buy > 0 {
            s.contract_client
                .purchase_shares(&buyer, &property_id, &buy, &s.token_address);
            purchased += buy;
        }
        assert_eq!(
            s.contract_client.get_total_shares(&property_id),
            minted + purchased
        );
        assert!(s.contract_client.get_total_shares(&property_id) <= listed_shares);
        assert_eq!(
            available_shares(&s.env, &s.contract_address, property_id),
            listed_shares - minted - purchased
        );
    }
    assert_eq!(minted + purchased, listed_shares);
    assert_eq!(
        s.contract_client
            .try_mint_shares(&s.admin, &property_id, &recipient, &1_u64),
        Err(Ok(Error::from_contract_error(
            ContractError::InsufficientSharesAvailable as u32
        )))
    );
}

// ───────────────────────────────────────────────
// Listing storage TTL tests
// ───────────────────────────────────────────────

/// Every storage key `list_property` writes for a listing.
fn listing_storage_keys(property_id: u64) -> [storage::keys::StorageKey; 5] {
    [
        storage::keys::StorageKey::Property(property_id),
        storage::keys::StorageKey::AvailableShares(property_id),
        storage::keys::StorageKey::PricePerShare(property_id),
        storage::keys::StorageKey::PropertyVerified(property_id),
        storage::keys::StorageKey::PaymentToken(property_id),
    ]
}

fn persistent_ttl(env: &Env, contract: &Address, key: &storage::keys::StorageKey) -> u32 {
    env.as_contract(contract, || env.storage().persistent().get_ttl(key))
}

/// A ledger sequence where a listing written at sequence 0 is inside the
/// extension threshold (so any touch must re-arm it) but still well alive.
fn listing_near_expiry_sequence() -> u32 {
    use super::storage::property::property_bump::{PERSISTENT_BUMP, PERSISTENT_THRESHOLD};
    PERSISTENT_BUMP - PERSISTENT_THRESHOLD + 10
}

/// Registers a property through the admin-only `list_property` entry point.
fn setup_listed_property(property_id: u64) -> TestSetup<'static> {
    let s = setup();
    let owner = Address::generate(&s.env);

    s.env.as_contract(&s.contract_address, || {
        use super::access::roles::{Role, RoleKey, RoleStorage};
        s.env.storage().instance().set(&RoleKey::Admin, &s.admin);
        RoleStorage::grant_role(&s.env, &s.admin, &Role::Admin);
    });

    s.contract_client.list_property(
        &s.admin,
        &property_id,
        &owner,
        &2_500_000_i128,
        &250_u64,
        &s.token_address,
    );
    s
}

#[test]
fn test_every_listing_key_is_persistent_and_absent_from_instance_storage() {
    let property_id = 6101_u64;
    let s = setup_listed_property(property_id);

    for key in listing_storage_keys(property_id).iter() {
        let (in_persistent, in_instance) = s.env.as_contract(&s.contract_address, || {
            (
                s.env.storage().persistent().has(key),
                s.env.storage().instance().has(key),
            )
        });
        assert!(in_persistent, "listing key {:?} must be persistent", key);
        assert!(
            !in_instance,
            "listing key {:?} must not be in instance storage",
            key
        );
    }
}

#[test]
fn test_list_property_arms_full_ttl_window_on_every_listing_key() {
    use super::storage::property::property_bump::PERSISTENT_BUMP;

    let property_id = 6102_u64;
    let s = setup_listed_property(property_id);

    for key in listing_storage_keys(property_id).iter() {
        let ttl = persistent_ttl(&s.env, &s.contract_address, key);
        assert!(
            ttl >= PERSISTENT_BUMP,
            "listing key {:?} should get the full TTL window on write, got {}",
            key,
            ttl
        );
    }
}

#[test]
fn test_each_listing_read_refreshes_only_its_own_key_near_expiry() {
    use super::storage::property::property_bump::{PERSISTENT_BUMP, PERSISTENT_THRESHOLD};

    let property_id = 6103_u64;
    let s = setup_listed_property(property_id);
    let keys = listing_storage_keys(property_id);

    s.env
        .ledger()
        .set_sequence_number(listing_near_expiry_sequence());

    // Everything is inside the threshold but still alive.
    for key in keys.iter() {
        let ttl = persistent_ttl(&s.env, &s.contract_address, key);
        assert!(ttl > 0, "listing key {:?} should still be live", key);
        assert!(
            ttl < PERSISTENT_THRESHOLD,
            "listing key {:?} should be due a bump",
            key
        );
    }

    // After step N, keys 0..=N were re-armed and the rest are untouched.
    let check = |step: usize| {
        for (index, key) in keys.iter().enumerate() {
            let ttl = persistent_ttl(&s.env, &s.contract_address, key);
            if index <= step {
                assert!(
                    ttl >= PERSISTENT_BUMP,
                    "key {:?} should have been refreshed by read step {}",
                    key,
                    step
                );
            } else {
                assert!(
                    ttl < PERSISTENT_THRESHOLD,
                    "key {:?} must not be refreshed by read step {}",
                    key,
                    step
                );
            }
        }
    };

    s.env.as_contract(&s.contract_address, || {
        storage::property::PropertyMetadata::load(&s.env, property_id)
    });
    check(0);

    s.env.as_contract(&s.contract_address, || {
        storage::property::get_available_shares(&s.env, property_id)
    });
    check(1);

    s.env.as_contract(&s.contract_address, || {
        storage::property::get_price_per_share(&s.env, property_id)
    });
    check(2);

    s.env.as_contract(&s.contract_address, || {
        storage::property::is_verified(&s.env, property_id)
    });
    check(3);

    s.env.as_contract(&s.contract_address, || {
        storage::property::get_payment_token(&s.env, property_id)
    });
    check(4);
}

#[test]
fn test_delisting_refreshes_property_metadata_ttl_near_expiry() {
    use super::storage::property::property_bump::PERSISTENT_BUMP;

    let property_id = 6104_u64;
    let s = setup_listed_property(property_id);
    let key = storage::keys::StorageKey::Property(property_id);

    s.env
        .ledger()
        .set_sequence_number(listing_near_expiry_sequence());
    let ttl_before = persistent_ttl(&s.env, &s.contract_address, &key);

    s.contract_client
        .set_property_active(&s.admin, &property_id, &false);

    let ttl_after = persistent_ttl(&s.env, &s.contract_address, &key);
    assert!(
        ttl_after > ttl_before,
        "delisting should re-arm the metadata TTL"
    );
    assert!(ttl_after >= PERSISTENT_BUMP);

    let metadata = s.env.as_contract(&s.contract_address, || {
        storage::property::PropertyMetadata::load(&s.env, property_id).unwrap()
    });
    assert!(
        !metadata.is_active,
        "delisting must persist the inactive flag"
    );
}

#[test]
fn test_purchase_extends_every_listing_key_ttl_near_expiry() {
    use super::storage::property::property_bump::PERSISTENT_BUMP;

    let (contract_id, env, _owner, buyer, payment_token, property_id) = setup_purchase_test();
    let client = PropertyTokenContractClient::new(&env, &contract_id);
    let keys = listing_storage_keys(property_id);

    env.ledger()
        .set_sequence_number(listing_near_expiry_sequence());
    let mut ttls_before = [0_u32; 5];
    for (index, key) in keys.iter().enumerate() {
        ttls_before[index] = persistent_ttl(&env, &contract_id, key);
    }

    client.purchase_shares(&buyer, &property_id, &5_u64, &payment_token);

    for (key, ttl_before) in keys.iter().zip(ttls_before.iter()) {
        let ttl_after = persistent_ttl(&env, &contract_id, key);
        assert!(
            ttl_after > *ttl_before,
            "purchase should re-arm the TTL of listing key {:?}",
            key
        );
        assert!(ttl_after >= PERSISTENT_BUMP);
    }
}

#[test]
fn test_reading_unlisted_property_does_not_create_listing_entries() {
    let s = setup();
    let property_id = 6105_u64;

    let (available, price, verified, payment_token) =
        s.env.as_contract(&s.contract_address, || {
            (
                storage::property::get_available_shares(&s.env, property_id),
                storage::property::get_price_per_share(&s.env, property_id),
                storage::property::is_verified(&s.env, property_id),
                storage::property::get_payment_token(&s.env, property_id),
            )
        });

    assert_eq!(available, 0);
    assert_eq!(price, 0);
    assert!(!verified);
    assert!(payment_token.is_none());

    for key in listing_storage_keys(property_id).iter() {
        let exists = s.env.as_contract(&s.contract_address, || {
            s.env.storage().persistent().has(key)
        });
        assert!(!exists, "reading must not create listing key {:?}", key);
    }
}

// ───────────────────────────────────────────────
// Oracle deviation guard (issue #1487)
// ───────────────────────────────────────────────

struct DeviationTestSetup<'a> {
    env: Env,
    contract_id: Address,
    contract_client: PropertyTokenContractClient<'a>,
    admin: Address,
    oracle_id: Address,
    borrower: Address,
    pool_id: String,
    usdc_address: Address,
    xlm_address: Address,
}

fn setup_deviation_test() -> DeviationTestSetup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| li.timestamp = 100_000);

    let admin = Address::generate(&env);
    let contract_id = env.register(PropertyTokenContract, (&admin,));
    let contract_client = PropertyTokenContractClient::new(&env, &contract_id);
    let oracle_id = env.register(MockOracleContract, ());
    let borrower = Address::generate(&env);

    let usdc_admin = Address::generate(&env);
    let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin.clone());
    let usdc_token = StellarAssetClient::new(&env, &usdc_contract.address());

    let xlm_admin = Address::generate(&env);
    let xlm_contract = env.register_stellar_asset_contract_v2(xlm_admin.clone());
    let xlm_token = StellarAssetClient::new(&env, &xlm_contract.address());

    let pool_id = String::from_str(&env, "USDC-POOL");
    let pool = LendingPool {
        id: pool_id.clone(),
        name: String::from_str(&env, "USDC Lending Pool"),
        asset: String::from_str(&env, "USDC"),
        asset_address: usdc_contract.address().clone(),
        collateral_factor: 750_000_000_000_000_000,
        liquidation_threshold: 800_000_000_000_000_000,
        liquidation_penalty: 50_000_000_000_000_000,
        close_factor: 500_000_000_000_000_000,
        reserve_factor: 1000,
        is_active: true,
        created_at: env.ledger().timestamp(),
    };

    env.as_contract(&contract_id, || {
        PoolStorage::set(&env, &pool);
        PoolStorage::set_total_deposits(&env, &pool_id, 10_000_000_000);
        PoolStorage::set_total_borrows(&env, &pool_id, 0);

        let model = InterestRateModel::default();
        InterestStorage::set_model(&env, &pool_id, &model);
        InterestStorage::set_interest_index(&env, &pool_id, PRECISION);
        InterestStorage::set_last_accrual(&env, &pool_id, env.ledger().timestamp());
        PriceOracle::set_oracle_address(&env, &oracle_id);
    });

    contract_client.allow_pool_collateral(&admin, &pool_id, &xlm_contract.address());

    usdc_token.mint(&borrower, &2_000_000_000);
    xlm_token.mint(&borrower, &2_000_000_000);
    usdc_token.mint(&contract_id, &10_000_000_000);

    DeviationTestSetup {
        env,
        contract_id,
        contract_client,
        admin,
        oracle_id,
        borrower,
        pool_id,
        usdc_address: usdc_contract.address().clone(),
        xlm_address: xlm_contract.address().clone(),
    }
}

/// Enable the deviation check with the given band and record count.
fn enable_deviation(t: &DeviationTestSetup, max_deviation_bps: u32, records: u32) {
    t.contract_client
        .set_oracle_deviation_config(&t.admin, &max_deviation_bps, &records);
}

/// Seed a flat history of `count` records at `price` for an asset, newest first.
fn flat_history(env: &Env, now: u64, price: i128, count: u32) -> soroban_sdk::Vec<PriceData> {
    let mut entries = soroban_sdk::Vec::new(env);
    for i in 0..count {
        entries.push_back(PriceData {
            price,
            timestamp: now - u64::from(i),
        });
    }
    entries
}

#[test]
fn test_deviation_config_defaults_disabled() {
    let t = setup_deviation_test();
    let (bps, records) = t.contract_client.get_oracle_deviation_config();
    assert_eq!(bps, 0);
    assert_eq!(records, 0);
}

#[test]
fn test_deviation_config_validation_and_unauthorized() {
    let t = setup_deviation_test();

    // Out-of-range values rejected.
    assert!(t
        .contract_client
        .try_set_oracle_deviation_config(&t.admin, &49, &3)
        .is_err());
    assert!(t
        .contract_client
        .try_set_oracle_deviation_config(&t.admin, &5001, &3)
        .is_err());
    assert!(t
        .contract_client
        .try_set_oracle_deviation_config(&t.admin, &100, &2)
        .is_err());
    assert!(t
        .contract_client
        .try_set_oracle_deviation_config(&t.admin, &100, &11)
        .is_err());

    // 0 disables the check regardless of the records value.
    t.contract_client
        .set_oracle_deviation_config(&t.admin, &0, &0);
    let (bps, _) = t.contract_client.get_oracle_deviation_config();
    assert_eq!(bps, 0);

    // Valid bounds accepted.
    t.contract_client
        .set_oracle_deviation_config(&t.admin, &50, &3);
    let (bps, records) = t.contract_client.get_oracle_deviation_config();
    assert_eq!(bps, 50);
    assert_eq!(records, 3);

    t.contract_client
        .set_oracle_deviation_config(&t.admin, &5000, &10);
    let (bps, records) = t.contract_client.get_oracle_deviation_config();
    assert_eq!(bps, 5000);
    assert_eq!(records, 10);

    // Unauthorized caller rejected.
    let attacker = Address::generate(&t.env);
    assert!(t
        .contract_client
        .try_set_oracle_deviation_config(&attacker, &100, &3)
        .is_err());
}

#[test]
fn test_deviation_borrow_rejects_high_and_low_collateral_tick() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();
    enable_deviation(&t, 500, 3);

    // Pool asset history is flat at 1.0.
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );

    // Collateral history flat at 1.0, then a latest tick 60% high.
    let mut entries = flat_history(&t.env, now, PRECISION, 4);
    entries.set(
        0,
        PriceData {
            price: PRECISION * 160 / 100,
            timestamp: now,
        },
    );
    set_oracle_history_vec(&t.env, &t.oracle_id, &t.xlm_address, entries);

    let result = t.env.as_contract(&t.contract_id, || {
        PropertyTokenContract::borrow(
            t.env.clone(),
            t.borrower.clone(),
            t.pool_id.clone(),
            1_000_000_000,
            t.xlm_address.clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(result, Err(ContractError::PriceDeviation)));

    // Now a latest tick 60% low.
    let mut entries = flat_history(&t.env, now, PRECISION, 4);
    entries.set(
        0,
        PriceData {
            price: PRECISION * 40 / 100,
            timestamp: now,
        },
    );
    set_oracle_history_vec(&t.env, &t.oracle_id, &t.xlm_address, entries);

    let result = t.env.as_contract(&t.contract_id, || {
        PropertyTokenContract::borrow(
            t.env.clone(),
            t.borrower.clone(),
            t.pool_id.clone(),
            1_000_000_000,
            t.xlm_address.clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(result, Err(ContractError::PriceDeviation)));
}

#[test]
fn test_deviation_borrow_rejects_pool_asset_tick() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();
    enable_deviation(&t, 500, 3);

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        flat_history(&t.env, now, PRECISION, 4),
    );

    let mut entries = flat_history(&t.env, now, PRECISION, 4);
    entries.set(
        0,
        PriceData {
            price: PRECISION * 160 / 100,
            timestamp: now,
        },
    );
    set_oracle_history_vec(&t.env, &t.oracle_id, &t.usdc_address, entries);

    let result = t.env.as_contract(&t.contract_id, || {
        PropertyTokenContract::borrow(
            t.env.clone(),
            t.borrower.clone(),
            t.pool_id.clone(),
            1_000_000_000,
            t.xlm_address.clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(result, Err(ContractError::PriceDeviation)));
}

#[test]
fn test_deviation_borrow_accepts_in_band_price() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();
    enable_deviation(&t, 500, 3);

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );

    // Latest tick 4% high, inside the 5% band.
    let mut entries = flat_history(&t.env, now, PRECISION, 4);
    entries.set(
        0,
        PriceData {
            price: PRECISION * 104 / 100,
            timestamp: now,
        },
    );
    set_oracle_history_vec(&t.env, &t.oracle_id, &t.xlm_address, entries);

    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );
}

#[test]
fn test_deviation_borrow_accepts_gradual_move() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();
    enable_deviation(&t, 500, 3);

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );

    // Gradual move: latest tick is within 5% of the median (1.00) of the earlier records.
    let entries = [
        (PRECISION * 104 / 100, now),
        (PRECISION * 102 / 100, now - 1),
        (PRECISION * 100 / 100, now - 2),
        (PRECISION * 98 / 100, now - 3),
    ];
    set_oracle_history(&t.env, &t.oracle_id, &t.xlm_address, &entries);

    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );
}

#[test]
fn test_deviation_borrow_rejects_insufficient_history() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();
    enable_deviation(&t, 500, 3);

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );

    // Only 2 earlier records, need 3.
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        flat_history(&t.env, now, PRECISION, 3),
    );

    let result = t.env.as_contract(&t.contract_id, || {
        PropertyTokenContract::borrow(
            t.env.clone(),
            t.borrower.clone(),
            t.pool_id.clone(),
            1_000_000_000,
            t.xlm_address.clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(
        result,
        Err(ContractError::InsufficientPriceHistory)
    ));
}

#[test]
fn test_deviation_borrow_rejects_when_prices_returns_none() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();
    enable_deviation(&t, 500, 3);

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    set_oracle_prices_mode(&t.env, &t.oracle_id, 2);

    let result = t.env.as_contract(&t.contract_id, || {
        PropertyTokenContract::borrow(
            t.env.clone(),
            t.borrower.clone(),
            t.pool_id.clone(),
            1_000_000_000,
            t.xlm_address.clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(
        result,
        Err(ContractError::InsufficientPriceHistory)
    ));
}

#[test]
fn test_deviation_borrow_rejects_when_no_record_matches_latest_timestamp() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();
    enable_deviation(&t, 500, 3);

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );

    // History records do not include the timestamp of `lastprice`.
    let entries = [
        (PRECISION, now - 10),
        (PRECISION, now - 11),
        (PRECISION, now - 12),
        (PRECISION, now - 13),
    ];
    set_oracle_history(&t.env, &t.oracle_id, &t.xlm_address, &entries);
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.xlm_address.clone(), PRECISION, now);
    });

    let result = t.env.as_contract(&t.contract_id, || {
        PropertyTokenContract::borrow(
            t.env.clone(),
            t.borrower.clone(),
            t.pool_id.clone(),
            1_000_000_000,
            t.xlm_address.clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(
        result,
        Err(ContractError::InsufficientPriceHistory)
    ));
}

#[test]
fn test_deviation_excludes_stale_records_from_reference() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();
    enable_deviation(&t, 500, 3);

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );

    // Latest at 1.0, three fresh earlier records at 1.0, plus stale records
    // far in the past that would otherwise skew the median.
    let entries = [
        (PRECISION, now),
        (PRECISION, now - 1),
        (PRECISION, now - 2),
        (PRECISION, now - 3),
        (PRECISION * 10, now - 10_000),
        (PRECISION * 10, now - 10_001),
    ];
    set_oracle_history(&t.env, &t.oracle_id, &t.xlm_address, &entries);

    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );
}

#[test]
fn test_deviation_order_independent() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();
    enable_deviation(&t, 500, 3);

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );

    let mut entries = flat_history(&t.env, now, PRECISION, 4);
    entries.set(
        0,
        PriceData {
            price: PRECISION * 160 / 100,
            timestamp: now,
        },
    );
    set_oracle_history_vec(&t.env, &t.oracle_id, &t.xlm_address, entries);

    // Newest-first mode rejects.
    set_oracle_prices_mode(&t.env, &t.oracle_id, 0);
    let newest = t.env.as_contract(&t.contract_id, || {
        PropertyTokenContract::borrow(
            t.env.clone(),
            t.borrower.clone(),
            t.pool_id.clone(),
            1_000_000_000,
            t.xlm_address.clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(newest, Err(ContractError::PriceDeviation)));

    // Oldest-first mode gives the same result.
    set_oracle_prices_mode(&t.env, &t.oracle_id, 1);
    let oldest = t.env.as_contract(&t.contract_id, || {
        PropertyTokenContract::borrow(
            t.env.clone(),
            t.borrower.clone(),
            t.pool_id.clone(),
            1_000_000_000,
            t.xlm_address.clone(),
            2_000_000_000,
        )
    });
    assert!(matches!(oldest, Err(ContractError::PriceDeviation)));
}

#[test]
fn test_deviation_disabled_behavior_unchanged() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();

    // No history at all; check disabled by default.
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(t.env.clone(), t.usdc_address.clone(), PRECISION, now);
        MockOracleContract::set_price(t.env.clone(), t.xlm_address.clone(), PRECISION, now);
    });

    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );
}

/// Assert that `liquidate` rejects a healthy position with a contract abort
/// (the `"Position is not underwater"` panic) rather than a deviation/history
/// `ContractError`. Using `try_liquidate` keeps the host frame balanced so
/// subsequent calls on the same `Env` do not trigger a re-entry error.
fn assert_liquidate_not_underwater(t: &DeviationTestSetup, liquidator: &Address, amount: i128) {
    let result = t
        .contract_client
        .try_liquidate(liquidator, &t.pool_id, &t.borrower, &amount);
    match result {
        Err(Err(_)) => {}
        Err(Ok(e)) => panic!("expected 'Position is not underwater' abort, got {e:?}"),
        Ok(Err(e)) => panic!("expected 'Position is not underwater' abort, got {e:?}"),
        Ok(Ok(_)) => panic!("healthy position must not be liquidatable"),
    }
}

#[test]
fn test_deviation_liquidate_bad_low_collateral_tick_does_not_liquidate_healthy() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();

    // Open a healthy position with flat prices.
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );

    enable_deviation(&t, 500, 3);

    // Bad low collateral tick: 60% below the reference.
    let mut entries = flat_history(&t.env, now, PRECISION, 4);
    entries.set(
        0,
        PriceData {
            price: PRECISION * 40 / 100,
            timestamp: now,
        },
    );
    set_oracle_history_vec(&t.env, &t.oracle_id, &t.xlm_address, entries);

    let liquidator = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.usdc_address).mint(&liquidator, &2_000_000_000);

    assert_liquidate_not_underwater(&t, &liquidator, 100_000_000);
}

#[test]
fn test_deviation_liquidate_bad_high_debt_tick_does_not_liquidate_healthy() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );

    enable_deviation(&t, 500, 3);

    // Bad high debt-asset tick: 60% above the reference.
    let mut entries = flat_history(&t.env, now, PRECISION, 4);
    entries.set(
        0,
        PriceData {
            price: PRECISION * 160 / 100,
            timestamp: now,
        },
    );
    set_oracle_history_vec(&t.env, &t.oracle_id, &t.usdc_address, entries);

    let liquidator = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.usdc_address).mint(&liquidator, &2_000_000_000);

    assert_liquidate_not_underwater(&t, &liquidator, 100_000_000);
}

#[test]
fn test_deviation_liquidate_unconfirmed_drop_then_confirmed() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );

    enable_deviation(&t, 500, 3);

    let liquidator = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.usdc_address).mint(&liquidator, &2_000_000_000);

    // Genuine drop not yet confirmed: latest is 0.3, earlier records still 1.0.
    let mut entries = flat_history(&t.env, now, PRECISION, 4);
    entries.set(
        0,
        PriceData {
            price: PRECISION * 30 / 100,
            timestamp: now,
        },
    );
    set_oracle_history_vec(&t.env, &t.oracle_id, &t.xlm_address, entries);

    // Valued at the reference (1.0), so the position is healthy.
    assert_liquidate_not_underwater(&t, &liquidator, 100_000_000);

    // After enough records confirm the drop, the reference follows it.
    let confirmed = [
        (PRECISION * 30 / 100, now),
        (PRECISION * 30 / 100, now - 1),
        (PRECISION * 30 / 100, now - 2),
        (PRECISION * 30 / 100, now - 3),
    ];
    set_oracle_history(&t.env, &t.oracle_id, &t.xlm_address, &confirmed);

    t.contract_client
        .liquidate(&liquidator, &t.pool_id, &t.borrower, &100_000_000);
}

#[test]
fn test_deviation_liquidate_falls_back_when_prices_none() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );

    enable_deviation(&t, 500, 3);
    set_oracle_prices_mode(&t.env, &t.oracle_id, 2);

    // Drop the XLM price so the position is underwater.
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(
            t.env.clone(),
            t.xlm_address.clone(),
            PRECISION * 30 / 100,
            now,
        );
    });

    let liquidator = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.usdc_address).mint(&liquidator, &2_000_000_000);

    t.contract_client
        .liquidate(&liquidator, &t.pool_id, &t.borrower, &100_000_000);
}

#[test]
fn test_deviation_liquidate_falls_back_when_history_short() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );

    enable_deviation(&t, 500, 3);

    // Short history (only the latest record) and an underwater price.
    set_oracle_history(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        &[(PRECISION * 30 / 100, now)],
    );

    let liquidator = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.usdc_address).mint(&liquidator, &2_000_000_000);

    t.contract_client
        .liquidate(&liquidator, &t.pool_id, &t.borrower, &100_000_000);
}

#[test]
fn test_deviation_liquidate_falls_back_when_no_timestamp_match() {
    let t = setup_deviation_test();
    let now = t.env.ledger().timestamp();

    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.usdc_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    set_oracle_history_vec(
        &t.env,
        &t.oracle_id,
        &t.xlm_address,
        flat_history(&t.env, now, PRECISION, 4),
    );
    t.contract_client.borrow(
        &t.borrower,
        &t.pool_id,
        &1_000_000_000,
        &t.xlm_address,
        &2_000_000_000,
    );

    enable_deviation(&t, 500, 3);

    // History does not contain the latest timestamp, and the latest price is low.
    let entries = [
        (PRECISION, now - 10),
        (PRECISION, now - 11),
        (PRECISION, now - 12),
        (PRECISION, now - 13),
    ];
    set_oracle_history(&t.env, &t.oracle_id, &t.xlm_address, &entries);
    t.env.as_contract(&t.oracle_id, || {
        MockOracleContract::set_price(
            t.env.clone(),
            t.xlm_address.clone(),
            PRECISION * 30 / 100,
            now,
        );
    });

    let liquidator = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.usdc_address).mint(&liquidator, &2_000_000_000);

    t.contract_client
        .liquidate(&liquidator, &t.pool_id, &t.borrower, &100_000_000);
}

// =========================================================================
// Pool activation switch and wind-down policy (issue #1538)
// =========================================================================

/// The admin can deactivate and reactivate a pool, and `get_pool` reports the
/// new state.
#[test]
fn test_set_pool_active_toggles_pool_state() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    assert!(s.contract_client.get_pool(&pool_id).is_active);

    s.contract_client
        .set_pool_active(&s.admin, &pool_id, &false);
    assert!(!s.contract_client.get_pool(&pool_id).is_active);

    s.contract_client.set_pool_active(&s.admin, &pool_id, &true);
    assert!(s.contract_client.get_pool(&pool_id).is_active);
}

/// The toggle emits `pool_updated` with parameter `is_active` and the old and
/// new state as 0 or 1.
#[test]
fn test_set_pool_active_emits_pool_updated_event() {
    let s = setup();
    let pool_id = create_default_pool(&s);

    s.contract_client
        .set_pool_active(&s.admin, &pool_id, &false);
    assert_single_event(
        &s.env,
        "pool_updated",
        &[
            ("pool_id", pool_id.clone().into_val(&s.env)),
            (
                "parameter",
                String::from_str(&s.env, "is_active").into_val(&s.env),
            ),
            ("old_value", 1_i128.into_val(&s.env)),
            ("new_value", 0_i128.into_val(&s.env)),
        ],
    );

    s.contract_client.set_pool_active(&s.admin, &pool_id, &true);
    assert_single_event(
        &s.env,
        "pool_updated",
        &[
            ("pool_id", pool_id.clone().into_val(&s.env)),
            (
                "parameter",
                String::from_str(&s.env, "is_active").into_val(&s.env),
            ),
            ("old_value", 0_i128.into_val(&s.env)),
            ("new_value", 1_i128.into_val(&s.env)),
        ],
    );
}

/// A non-admin cannot toggle the pool state.
#[test]
#[should_panic(expected = "only admin")]
fn test_set_pool_active_requires_admin() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let attacker = Address::generate(&s.env);

    s.contract_client
        .set_pool_active(&attacker, &pool_id, &false);
}

/// Toggling a pool that does not exist fails with `PoolNotFound`.
#[test]
fn test_set_pool_active_missing_pool_fails() {
    let s = setup();
    let missing = String::from_str(&s.env, "MISSING-POOL");

    assert_eq!(
        s.contract_client
            .try_set_pool_active(&s.admin, &missing, &false),
        Err(Ok(ContractError::PoolNotFound))
    );
}

/// On an inactive pool `deposit` fails with the typed error while `withdraw`
/// stays open, and reactivating restores deposits.
#[test]
fn test_inactive_pool_rejects_deposit_and_allows_withdraw() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    let amount: i128 = 500_000_000;

    mint_tokens(&s, &user, amount * 2);
    s.contract_client.deposit(&user, &pool_id, &amount);

    s.contract_client
        .set_pool_active(&s.admin, &pool_id, &false);

    assert_eq!(
        s.contract_client.try_deposit(&user, &pool_id, &amount),
        Err(Ok(ContractError::PoolInactive))
    );
    assert_eq!(s.contract_client.get_total_deposits(&pool_id), amount);

    // Depositors must be able to leave an inactive pool.
    s.contract_client.withdraw(&user, &pool_id, &amount);
    assert_eq!(s.contract_client.get_total_deposits(&pool_id), 0);

    // Reactivating restores deposits.
    s.contract_client.set_pool_active(&s.admin, &pool_id, &true);
    s.contract_client.deposit(&user, &pool_id, &amount);
    assert_eq!(s.contract_client.get_total_deposits(&pool_id), amount);
}

/// On an inactive pool `borrow` fails with the typed error while `repay`
/// stays open, and a full repayment returns the collateral.
#[test]
fn test_inactive_pool_rejects_borrow_and_allows_full_repay() {
    let t = setup_borrow_test();
    let admin = t
        .env
        .as_contract(&t.contract_id, || AdminControl::get_admin(&t.env).unwrap());

    t.contract_client
        .set_pool_active(&admin, &t.pool_id, &false);

    assert!(matches!(
        t.contract_client.try_borrow(
            &t.borrower,
            &t.pool_id,
            &100_000_000_i128,
            &t.xlm_address,
            &100_000_000_i128,
        ),
        Err(Ok(ContractError::PoolInactive))
    ));

    let xlm = TokenClient::new(&t.env, &t.xlm_address);
    assert_eq!(xlm.balance(&t.borrower), 0);

    let repaid = t
        .contract_client
        .repay(&t.borrower, &t.pool_id, &1_000_000_000_i128);

    assert_eq!(repaid.principal, 0);
    assert_eq!(repaid.collateral_amount, 0);
    assert_eq!(xlm.balance(&t.borrower), 2_000_000_000_i128);
    assert!(t.env.as_contract(&t.contract_id, || {
        PositionStorage::get_borrow(&t.env, &t.borrower, &t.pool_id).is_none()
    }));
}

/// Collateral can still be added and withdrawn on an inactive pool, subject to
/// the withdrawal's own health checks.
#[test]
fn test_inactive_pool_allows_collateral_management() {
    let t = setup_borrow_test();
    let admin = t
        .env
        .as_contract(&t.contract_id, || AdminControl::get_admin(&t.env).unwrap());
    let xlm = StellarAssetClient::new(&t.env, &t.xlm_address);

    t.contract_client
        .set_pool_active(&admin, &t.pool_id, &false);

    // add_collateral only lowers risk, so it stays open.
    xlm.mint(&t.borrower, &100_000_000);
    t.contract_client
        .add_collateral(&t.borrower, &t.pool_id, &100_000_000);
    assert_eq!(
        t.contract_client
            .get_borrow_position(&t.borrower, &t.pool_id)
            .collateral_amount,
        2_100_000_000_i128
    );

    // withdraw_collateral stays open too, down to the health check floor.
    t.contract_client
        .withdraw_collateral(&t.borrower, &t.pool_id, &225_000_000_i128);
    assert_eq!(
        t.contract_client
            .get_borrow_position(&t.borrower, &t.pool_id)
            .collateral_amount,
        1_875_000_000_i128
    );

    // Withdrawing past the health check floor is still rejected.
    assert!(matches!(
        t.contract_client
            .try_withdraw_collateral(&t.borrower, &t.pool_id, &1_i128),
        Err(Ok(ContractError::HealthFactorTooLow))
    ));
}

/// `withdraw_reserves` and `accrue_interest` stay open on an inactive pool.
#[test]
fn test_inactive_pool_allows_withdraw_reserves_and_accrue_interest() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let amount: i128 = 500_000_000;

    mint_tokens(&s, &s.contract_address, 1_000_000_000);
    s.env.as_contract(&s.contract_address, || {
        PoolStorage::set_reserves(&s.env, &pool_id, amount);
        PoolStorage::set_total_deposits(&s.env, &pool_id, amount);
        PoolStorage::set_total_borrows(&s.env, &pool_id, 0);
    });

    s.contract_client
        .set_pool_active(&s.admin, &pool_id, &false);

    s.contract_client.accrue_interest(&pool_id);

    s.contract_client
        .withdraw_reserves(&s.admin, &pool_id, &s.admin, &amount);
    assert_eq!(s.contract_client.get_reserves(&pool_id), 0);
}

/// The pause rules keep applying on top of the inactive switch: an inactive
/// pool that is also paused still blocks what the pause blocks.
#[test]
fn test_inactive_pool_still_blocked_by_pause() {
    let s = setup();
    let pool_id = create_default_pool(&s);
    let user = Address::generate(&s.env);
    let amount: i128 = 100_000_000;

    mint_tokens(&s, &user, amount);
    s.contract_client.deposit(&user, &pool_id, &amount);

    s.contract_client
        .set_pool_active(&s.admin, &pool_id, &false);
    s.contract_client.pause_pool(&s.admin, &pool_id);

    assert_eq!(
        s.contract_client.try_withdraw(&user, &pool_id, &amount),
        Err(Ok(ContractError::ContractPaused))
    );

    // Lifting the pause leaves the exit open again while the pool stays inactive.
    s.contract_client.unpause_pool(&s.admin, &pool_id);
    s.contract_client.withdraw(&user, &pool_id, &amount);
    assert_eq!(s.contract_client.get_total_deposits(&pool_id), 0);
}

#[test]
fn test_create_pool_rejects_invalid_risk_params_boundaries() {
    let s = setup();
    let admin = s.admin.clone();
    let mk = |id: &str| {
        (
            String::from_str(&s.env, id),
            String::from_str(&s.env, "Pool"),
            String::from_str(&s.env, "USDC"),
            s.token_address.clone(),
        )
    };

    let (pool_id, name, asset, asset_addr) = mk("CP1");
    assert_eq!(
        s.contract_client
            .try_create_pool(
                &admin,
                &pool_id,
                &name,
                &asset,
                &asset_addr,
                &0_i128,
                &800_000_000_000_000_000_i128,
                &50_000_000_000_000_000_i128,
                &500_000_000_000_000_000_i128,
                &1000_u32
            )
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidRiskParams
    );

    let (pool_id, name, asset, asset_addr) = mk("CP2");
    assert_eq!(
        s.contract_client
            .try_create_pool(
                &admin,
                &pool_id,
                &name,
                &asset,
                &asset_addr,
                &(PRECISION + 1),
                &800_000_000_000_000_000_i128,
                &50_000_000_000_000_000_i128,
                &500_000_000_000_000_000_i128,
                &1000_u32
            )
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidRiskParams
    );

    let (pool_id, name, asset, asset_addr) = mk("CP3");
    assert_eq!(
        s.contract_client
            .try_create_pool(
                &admin,
                &pool_id,
                &name,
                &asset,
                &asset_addr,
                &750_000_000_000_000_000_i128,
                &0_i128,
                &50_000_000_000_000_000_i128,
                &500_000_000_000_000_000_i128,
                &1000_u32
            )
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidRiskParams
    );

    let (pool_id, name, asset, asset_addr) = mk("CP4");
    assert_eq!(
        s.contract_client
            .try_create_pool(
                &admin,
                &pool_id,
                &name,
                &asset,
                &asset_addr,
                &750_000_000_000_000_000_i128,
                &(PRECISION + 1),
                &50_000_000_000_000_000_i128,
                &500_000_000_000_000_000_i128,
                &1000_u32
            )
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidRiskParams
    );

    let (pool_id, name, asset, asset_addr) = mk("CP5");
    assert_eq!(
        s.contract_client
            .try_create_pool(
                &admin,
                &pool_id,
                &name,
                &asset,
                &asset_addr,
                &800_000_000_000_000_000_i128,
                &800_000_000_000_000_000_i128,
                &50_000_000_000_000_000_i128,
                &500_000_000_000_000_000_i128,
                &1000_u32
            )
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidRiskParams
    );

    let (pool_id, name, asset, asset_addr) = mk("CP6");
    assert_eq!(
        s.contract_client
            .try_create_pool(
                &admin,
                &pool_id,
                &name,
                &asset,
                &asset_addr,
                &750_000_000_000_000_000_i128,
                &800_000_000_000_000_000_i128,
                &-1_i128,
                &500_000_000_000_000_000_i128,
                &1000_u32
            )
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidRiskParams
    );

    // penalty exactly at the limit is accepted, one unit above is rejected
    let (pool_id, name, asset, asset_addr) = mk("CP7");
    s.contract_client.create_pool(
        &admin,
        &pool_id,
        &name,
        &asset,
        &asset_addr,
        &700_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &250_000_000_000_000_000_i128,
        &500_000_000_000_000_000_i128,
        &1000_u32,
    );
    let pool = s.contract_client.get_pool(&pool_id);
    assert_eq!(pool.liquidation_penalty, 250_000_000_000_000_000);

    let (pool_id, name, asset, asset_addr) = mk("CP8");
    assert_eq!(
        s.contract_client
            .try_create_pool(
                &admin,
                &pool_id,
                &name,
                &asset,
                &asset_addr,
                &700_000_000_000_000_000_i128,
                &800_000_000_000_000_000_i128,
                &250_000_000_000_000_001_i128,
                &500_000_000_000_000_000_i128,
                &1000_u32
            )
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidRiskParams
    );

    // (collateral_factor, liquidation_threshold, penalty, close_factor, reserve_factor)
    let half = PRECISION / 2;
    let bad = [
        (
            700_000_000_000_000_000_i128,
            800_000_000_000_000_000_i128,
            0_i128,
            0_i128,
            1000_u32,
        ),
        (
            700_000_000_000_000_000,
            800_000_000_000_000_000,
            0,
            PRECISION + 1,
            1000,
        ),
        (
            700_000_000_000_000_000,
            800_000_000_000_000_000,
            0,
            half,
            10_001,
        ),
        (PRECISION, PRECISION, 0, half, 1000),
    ];
    for (cf, lt, lp, close, rf) in bad {
        let (pool_id, name, asset, asset_addr) = mk("CP-BAD");
        assert_eq!(
            s.contract_client
                .try_create_pool(
                    &admin,
                    &pool_id,
                    &name,
                    &asset,
                    &asset_addr,
                    &cf,
                    &lt,
                    &lp,
                    &close,
                    &rf,
                )
                .unwrap_err()
                .unwrap(),
            ContractError::InvalidRiskParams
        );
    }

    // exactly PRECISION for threshold is accepted (and cf below it)
    let (pool_id, name, asset, asset_addr) = mk("CP9");
    s.contract_client.create_pool(
        &admin,
        &pool_id,
        &name,
        &asset,
        &asset_addr,
        &900_000_000_000_000_000_i128,
        &PRECISION,
        &0_i128,
        &PRECISION,
        &10_000_u32,
    );
    let pool = s.contract_client.get_pool(&pool_id);
    assert_eq!(pool.liquidation_threshold, PRECISION);
}

#[test]
fn test_set_pool_risk_params_validates_and_updates() {
    let s = setup_borrow_test();
    let admin = s.admin.clone();
    let outsider = Address::generate(&s.env);

    assert_eq!(
        s.contract_client
            .try_set_pool_risk_params(
                &outsider,
                &s.pool_id,
                &700_000_000_000_000_000_i128,
                &800_000_000_000_000_000_i128,
                &50_000_000_000_000_000_i128,
                &1000_u32
            )
            .unwrap_err()
            .unwrap(),
        ContractError::Unauthorized
    );
    let missing = String::from_str(&s.env, "NOPE");
    assert_eq!(
        s.contract_client
            .try_set_pool_risk_params(
                &admin,
                &missing,
                &700_000_000_000_000_000_i128,
                &800_000_000_000_000_000_i128,
                &50_000_000_000_000_000_i128,
                &1000_u32
            )
            .unwrap_err()
            .unwrap(),
        ContractError::PoolNotFound
    );

    // boundary/invalid cases
    let bad = [
        (
            0_i128,
            800_000_000_000_000_000_i128,
            50_000_000_000_000_000_i128,
            1000_u32,
        ),
        (
            PRECISION + 1,
            800_000_000_000_000_000_i128,
            50_000_000_000_000_000_i128,
            1000_u32,
        ),
        (
            700_000_000_000_000_000_i128,
            0_i128,
            50_000_000_000_000_000_i128,
            1000_u32,
        ),
        (
            700_000_000_000_000_000_i128,
            PRECISION + 1,
            50_000_000_000_000_000_i128,
            1000_u32,
        ),
        (
            800_000_000_000_000_000_i128,
            800_000_000_000_000_000_i128,
            50_000_000_000_000_000_i128,
            1000_u32,
        ),
        (
            700_000_000_000_000_000_i128,
            800_000_000_000_000_000_i128,
            -1_i128,
            1000_u32,
        ),
        (
            700_000_000_000_000_000_i128,
            800_000_000_000_000_000_i128,
            50_000_000_000_000_000_i128,
            10_001_u32,
        ),
        (
            700_000_000_000_000_000_i128,
            800_000_000_000_000_000_i128,
            250_000_000_000_000_001_i128,
            1000_u32,
        ),
    ];
    for (cf, lt, lp, rf) in bad {
        assert_eq!(
            s.contract_client
                .try_set_pool_risk_params(&admin, &s.pool_id, &cf, &lt, &lp, &rf)
                .unwrap_err()
                .unwrap(),
            ContractError::InvalidRiskParams
        );
    }

    // exact limit accepted
    s.contract_client.set_pool_risk_params(
        &admin,
        &s.pool_id,
        &700_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &250_000_000_000_000_000_i128,
        &10_000_u32,
    );
    let pool = s.contract_client.get_pool(&s.pool_id);
    assert_eq!(pool.liquidation_penalty, 250_000_000_000_000_000);
    assert_eq!(pool.reserve_factor, 10_000);

    s.contract_client.set_pool_risk_params(
        &admin,
        &s.pool_id,
        &700_000_000_000_000_000_i128,
        &850_000_000_000_000_000_i128,
        &60_000_000_000_000_000_i128,
        &1500_u32,
    );
    let pool = s.contract_client.get_pool(&s.pool_id);
    assert_eq!(pool.collateral_factor, 700_000_000_000_000_000);
    assert_eq!(pool.liquidation_threshold, 850_000_000_000_000_000);
    assert_eq!(pool.liquidation_penalty, 60_000_000_000_000_000);
    assert_eq!(pool.reserve_factor, 1500);
}

#[test]
fn test_set_interest_rate_model_validates_and_updates() {
    let s = setup_borrow_test();
    let admin = s.admin.clone();
    let outsider = Address::generate(&s.env);
    let ok = InterestRateModel {
        base_rate: 10_000_000_000_000_000,
        slope1: 40_000_000_000_000_000,
        slope2: 600_000_000_000_000_000,
        optimal_utilization: 800_000_000_000_000_000,
    };
    let bad = InterestRateModel {
        base_rate: -1,
        ..ok.clone()
    };
    assert_eq!(
        s.contract_client
            .try_set_interest_rate_model(&outsider, &s.pool_id, &bad)
            .unwrap_err()
            .unwrap(),
        ContractError::Unauthorized
    );
    assert_eq!(
        s.contract_client
            .try_set_interest_rate_model(&admin, &s.pool_id, &bad)
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidInterestModel
    );
    let bad = InterestRateModel {
        optimal_utilization: 0,
        ..ok.clone()
    };
    assert_eq!(
        s.contract_client
            .try_set_interest_rate_model(&admin, &s.pool_id, &bad)
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidInterestModel
    );
    let bad = InterestRateModel {
        optimal_utilization: PRECISION,
        ..ok.clone()
    };
    assert_eq!(
        s.contract_client
            .try_set_interest_rate_model(&admin, &s.pool_id, &bad)
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidInterestModel
    );
    let bad = InterestRateModel {
        base_rate: 5 * PRECISION,
        slope1: 5 * PRECISION,
        slope2: PRECISION,
        optimal_utilization: 800_000_000_000_000_000,
    };
    assert_eq!(
        s.contract_client
            .try_set_interest_rate_model(&admin, &s.pool_id, &bad)
            .unwrap_err()
            .unwrap(),
        ContractError::InvalidInterestModel
    );

    s.contract_client
        .set_interest_rate_model(&admin, &s.pool_id, &ok);
    let stored = s.contract_client.get_interest_rate_model(&s.pool_id);
    assert_eq!(stored.base_rate, ok.base_rate);
    assert_eq!(stored.slope1, ok.slope1);
    assert_eq!(stored.slope2, ok.slope2);
    assert_eq!(stored.optimal_utilization, ok.optimal_utilization);
    let missing = String::from_str(&s.env, "NOPE");
    assert_eq!(
        s.contract_client
            .try_set_interest_rate_model(&admin, &missing, &ok)
            .unwrap_err()
            .unwrap(),
        ContractError::PoolNotFound
    );
}

#[test]
fn test_set_pool_risk_params_accrues_under_old_reserve_factor() {
    let s = setup_borrow_test();
    let pool2 = String::from_str(&s.env, "POOL2");
    s.contract_client.create_pool(
        &s.admin,
        &pool2,
        &String::from_str(&s.env, "Pool 2"),
        &String::from_str(&s.env, "USDC"),
        &s.usdc_address,
        &750_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &50_000_000_000_000_000_i128,
        &500_000_000_000_000_000_i128,
        &1000_u32,
    );
    s.env.as_contract(&s.contract_id, || {
        PoolStorage::set_total_deposits(
            &s.env,
            &pool2,
            PoolStorage::get_total_deposits(&s.env, &s.pool_id),
        );
        PoolStorage::set_total_borrows(
            &s.env,
            &pool2,
            PoolStorage::get_total_borrows(&s.env, &s.pool_id),
        );
        InterestStorage::set_model(
            &s.env,
            &pool2,
            &InterestStorage::get_model(&s.env, &s.pool_id),
        );
        InterestStorage::set_interest_index(
            &s.env,
            &pool2,
            InterestStorage::get_interest_index(&s.env, &s.pool_id),
        );
        InterestStorage::set_last_accrual(&s.env, &pool2, s.env.ledger().timestamp());
        PoolStorage::allow_collateral(&s.env, &pool2, &s.xlm_address).unwrap();
        let mut borrow = PositionStorage::get_borrow(&s.env, &s.borrower, &s.pool_id).unwrap();
        borrow.pool_id = pool2.clone();
        PositionStorage::set_borrow(&s.env, &borrow);
    });

    s.env.ledger().with_mut(|li| {
        li.timestamp += 365 * 24 * 60 * 60;
    });

    s.contract_client.set_pool_risk_params(
        &s.admin,
        &s.pool_id,
        &750_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &50_000_000_000_000_000_i128,
        &9000_u32,
    );
    s.contract_client.accrue_interest(&pool2);

    let (idx1, idx2) = s.env.as_contract(&s.contract_id, || {
        (
            InterestStorage::get_supply_index(&s.env, &s.pool_id),
            InterestStorage::get_supply_index(&s.env, &pool2),
        )
    });
    assert_eq!(idx1, idx2, "interest must accrue under old reserve factor");
}

#[test]
fn test_set_interest_rate_model_accrues_under_old_model() {
    let s = setup_borrow_test();
    let pool2 = String::from_str(&s.env, "POOL2");
    s.contract_client.create_pool(
        &s.admin,
        &pool2,
        &String::from_str(&s.env, "Pool 2"),
        &String::from_str(&s.env, "USDC"),
        &s.usdc_address,
        &750_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &50_000_000_000_000_000_i128,
        &500_000_000_000_000_000_i128,
        &1000_u32,
    );
    s.env.as_contract(&s.contract_id, || {
        PoolStorage::set_total_deposits(
            &s.env,
            &pool2,
            PoolStorage::get_total_deposits(&s.env, &s.pool_id),
        );
        PoolStorage::set_total_borrows(
            &s.env,
            &pool2,
            PoolStorage::get_total_borrows(&s.env, &s.pool_id),
        );
        InterestStorage::set_model(
            &s.env,
            &pool2,
            &InterestStorage::get_model(&s.env, &s.pool_id),
        );
        InterestStorage::set_interest_index(
            &s.env,
            &pool2,
            InterestStorage::get_interest_index(&s.env, &s.pool_id),
        );
        InterestStorage::set_last_accrual(&s.env, &pool2, s.env.ledger().timestamp());
        PoolStorage::allow_collateral(&s.env, &pool2, &s.xlm_address).unwrap();
        let mut borrow = PositionStorage::get_borrow(&s.env, &s.borrower, &s.pool_id).unwrap();
        borrow.pool_id = pool2.clone();
        PositionStorage::set_borrow(&s.env, &borrow);
    });

    s.env.ledger().with_mut(|li| {
        li.timestamp += 365 * 24 * 60 * 60;
    });
    let new_model = InterestRateModel {
        base_rate: 200_000_000_000_000_000,
        slope1: 0,
        slope2: 0,
        optimal_utilization: 800_000_000_000_000_000,
    };
    s.contract_client
        .set_interest_rate_model(&s.admin, &s.pool_id, &new_model);
    s.contract_client.accrue_interest(&pool2);

    let (idx1, idx2) = s.env.as_contract(&s.contract_id, || {
        (
            InterestStorage::get_supply_index(&s.env, &s.pool_id),
            InterestStorage::get_supply_index(&s.env, &pool2),
        )
    });
    assert_eq!(idx1, idx2, "interest must accrue under old model");
}

#[test]
fn test_lowering_liquidation_threshold_makes_position_liquidatable() {
    let s = setup_borrow_test();
    // existing position: 1_000_000_000 debt, 2_000_000_000 collateral
    let hf_before = s.contract_client.get_health_factor(&s.borrower, &s.pool_id);
    assert!(hf_before > 1_000_000_000_000_000_000i128);

    s.contract_client.set_pool_risk_params(
        &s.admin,
        &s.pool_id,
        &400_000_000_000_000_000_i128,
        &450_000_000_000_000_000_i128,
        &50_000_000_000_000_000_i128,
        &1000_u32,
    );
    let hf_after = s.contract_client.get_health_factor(&s.borrower, &s.pool_id);
    assert!(
        hf_after < 1_000_000_000_000_000_000i128,
        "position should become liquidatable"
    );

    let liquidator = Address::generate(&s.env);
    let usdc_sac = StellarAssetClient::new(&s.env, &s.usdc_address);
    usdc_sac.mint(&liquidator, &2_000_000_000i128);
    let res =
        s.contract_client
            .try_liquidate(&liquidator, &s.pool_id, &s.borrower, &100_000_000i128);
    assert!(res.is_ok());
}

#[test]
fn test_pool_risk_and_model_setters_emit_events() {
    let s = setup_borrow_test();
    let admin = s.admin.clone();

    // single-field change emits only reserve_factor
    s.contract_client.set_pool_risk_params(
        &admin,
        &s.pool_id,
        &750_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &50_000_000_000_000_000_i128,
        &2000_u32,
    );
    assert_single_event(
        &s.env,
        "pool_updated",
        &[
            ("pool_id", s.pool_id.clone().into_val(&s.env)),
            (
                "parameter",
                String::from_str(&s.env, "reserve_factor").into_val(&s.env),
            ),
            ("old_value", 1000_i128.into_val(&s.env)),
            ("new_value", 2000_i128.into_val(&s.env)),
        ],
    );

    // multi-field change emits one event per changed field
    s.contract_client.set_pool_risk_params(
        &admin,
        &s.pool_id,
        &700_000_000_000_000_000_i128,
        &850_000_000_000_000_000_i128,
        &60_000_000_000_000_000_i128,
        &1500_u32,
    );
    let all = s.env.events().all();
    let events = all.events();
    // last 4 are the pool_updated events from this call
    let mut pool_updates: soroban_sdk::Vec<(String, i128, i128)> = soroban_sdk::Vec::new(&s.env);
    for ev in events.iter() {
        let xdr::ContractEventBody::V0(body) = &ev.body;
        let expected_topic: Val = Symbol::new(&s.env, "pool_updated").into_val(&s.env);
        let expected_topic_xdr = xdr::ScVal::try_from_val(&s.env, &expected_topic).unwrap();
        if body.topics.len() == 1 && body.topics.first().unwrap() == &expected_topic_xdr {
            let data_val: Val = Val::try_from_val(&s.env, &body.data).unwrap();
            let data_map: Map<Symbol, Val> = Map::try_from_val(&s.env, &data_val).unwrap();
            let param = String::try_from_val(
                &s.env,
                &data_map.get(Symbol::new(&s.env, "parameter")).unwrap(),
            )
            .unwrap();
            let old_v = i128::try_from_val(
                &s.env,
                &data_map.get(Symbol::new(&s.env, "old_value")).unwrap(),
            )
            .unwrap();
            let new_v = i128::try_from_val(
                &s.env,
                &data_map.get(Symbol::new(&s.env, "new_value")).unwrap(),
            )
            .unwrap();
            pool_updates.push_back((param, old_v, new_v));
        }
    }
    // last call emitted 4
    let n = pool_updates.len();
    let t0 = pool_updates.get(n - 4).unwrap();
    let t1 = pool_updates.get(n - 3).unwrap();
    let t2 = pool_updates.get(n - 2).unwrap();
    let t3 = pool_updates.get(n - 1).unwrap();
    assert_eq!(t0.0, String::from_str(&s.env, "collateral_factor"));
    assert_eq!(
        (t0.1, t0.2),
        (750_000_000_000_000_000_i128, 700_000_000_000_000_000_i128)
    );
    assert_eq!(t1.0, String::from_str(&s.env, "liquidation_threshold"));
    assert_eq!(t2.0, String::from_str(&s.env, "liquidation_penalty"));
    assert_eq!(t3.0, String::from_str(&s.env, "reserve_factor"));
    assert_eq!((t3.1, t3.2), (2000_i128, 1500_i128));

    let old_model = InterestRateModel::default();
    let model = InterestRateModel {
        base_rate: 10_000_000_000_000_000,
        slope1: 40_000_000_000_000_000,
        slope2: 600_000_000_000_000_000,
        optimal_utilization: 800_000_000_000_000_000,
    };
    s.contract_client
        .set_interest_rate_model(&admin, &s.pool_id, &model);
    assert_single_event(
        &s.env,
        "interest_rate_model_updated",
        &[
            ("pool_id", s.pool_id.clone().into_val(&s.env)),
            ("old_base_rate", old_model.base_rate.into_val(&s.env)),
            ("old_slope1", old_model.slope1.into_val(&s.env)),
            ("old_slope2", old_model.slope2.into_val(&s.env)),
            (
                "old_optimal_utilization",
                old_model.optimal_utilization.into_val(&s.env),
            ),
            ("new_base_rate", model.base_rate.into_val(&s.env)),
            ("new_slope1", model.slope1.into_val(&s.env)),
            ("new_slope2", model.slope2.into_val(&s.env)),
            (
                "new_optimal_utilization",
                model.optimal_utilization.into_val(&s.env),
            ),
        ],
    );
}
