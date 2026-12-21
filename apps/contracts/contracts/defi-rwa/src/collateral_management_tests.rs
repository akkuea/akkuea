//! Tests for `add_collateral`, `withdraw_collateral` and the partial-repayment
//! rule (issue #1453).
//!
//! Every position here borrows 1_000_000_000 of the pool asset against
//! 2_000_000_000 of the collateral asset, with both assets priced at 1.0 and
//! using the same decimals. The default pool has a 75% collateral factor and an
//! 80% liquidation threshold, so the starting health factor is 1.6. `borrow`
//! requires at least 1.5, which makes 1.5 the binding limit for a withdrawal:
//! the position needs 1_875_000_000 of collateral, so 125_000_000 is the most
//! that can be withdrawn.

extern crate std;

use super::*;
use crate::oracle_types::{Asset, PriceData};
use soroban_sdk::{
    events::Event as _,
    testutils::{Address as _, Events as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Env, String, Symbol,
};

const DEBT: i128 = 1_000_000_000;
const COLLATERAL: i128 = 2_000_000_000;
/// Collateral that holds the health factor at exactly 1.5.
const MIN_COLLATERAL: i128 = 1_875_000_000;
const LIQUIDITY: i128 = 10_000_000_000;

#[contract]
struct CollateralOracle;

#[contractimpl]
impl CollateralOracle {
    pub fn set_price(env: Env, asset: Address, price: i128, timestamp: u64) {
        env.storage().persistent().set(
            &(Symbol::new(&env, "price"), asset),
            &PriceData { price, timestamp },
        );
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Stellar(address) => env
                .storage()
                .persistent()
                .get(&(Symbol::new(&env, "price"), address)),
            Asset::Other(_) => None,
        }
    }

    pub fn decimals(_env: Env) -> u32 {
        18
    }

    pub fn resolution(_env: Env) -> u32 {
        1
    }

    pub fn base(env: Env) -> Asset {
        Asset::Other(Symbol::new(&env, "USD"))
    }

    pub fn assets(env: Env) -> soroban_sdk::Vec<Asset> {
        soroban_sdk::Vec::new(&env)
    }
}

struct Setup<'a> {
    env: Env,
    admin: Address,
    contract: Address,
    client: PropertyTokenContractClient<'a>,
    oracle: Address,
    asset: Address,
    collateral: Address,
    pool_id: String,
    borrower: Address,
}

fn create_pool(
    s_env: &Env,
    client: &PropertyTokenContractClient,
    admin: &Address,
    pool_id: &String,
    asset: &Address,
    collateral_factor: i128,
    liquidation_threshold: i128,
) {
    client.create_pool(
        admin,
        pool_id,
        &String::from_str(s_env, "Pool"),
        &String::from_str(s_env, "USD"),
        asset,
        &collateral_factor,
        &liquidation_threshold,
        &50_000_000_000_000_000_i128,
        &500_000_000_000_000_000_i128,
        &1000_u32,
    );
}

fn fund_pool(s: &Setup, pool_id: &String) {
    let depositor = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.asset).mint(&depositor, &LIQUIDITY);
    s.client.deposit(&depositor, pool_id, &LIQUIDITY);
}

/// An environment with the default pool funded, an oracle pricing both assets
/// at 1.0, and a borrower holding collateral but no position yet.
fn setup_empty() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract = env.register(PropertyTokenContract, (&admin,));
    let client = PropertyTokenContractClient::new(&env, &contract);
    let oracle = env.register(CollateralOracle, ());
    let asset = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address()
        .clone();
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address()
        .clone();
    let pool_id = String::from_str(&env, "COLLATERAL-POOL");

    create_pool(
        &env,
        &client,
        &admin,
        &pool_id,
        &asset,
        750_000_000_000_000_000,
        800_000_000_000_000_000,
    );
    client.allow_pool_collateral(&admin, &pool_id, &collateral);
    client.set_oracle(&oracle, &admin);
    client.set_oracle_config(&admin, &u64::MAX, &0_i128);

    let s = Setup {
        env,
        admin,
        contract,
        client,
        oracle,
        asset,
        collateral,
        pool_id,
        borrower: Address::generate(&Env::default()),
    };
    let borrower = Address::generate(&s.env);
    set_price(&s, &s.asset, PRECISION);
    set_price(&s, &s.collateral, PRECISION);
    fund_pool(&s, &s.pool_id);
    StellarAssetClient::new(&s.env, &s.collateral).mint(&borrower, &(3 * COLLATERAL));
    Setup { borrower, ..s }
}

/// `setup_empty` plus the standard position: `DEBT` against `COLLATERAL`.
fn setup_position() -> Setup<'static> {
    let s = setup_empty();
    s.client
        .borrow(&s.borrower, &s.pool_id, &DEBT, &s.collateral, &COLLATERAL);
    s
}

fn set_price(s: &Setup, asset: &Address, price: i128) {
    s.env.as_contract(&s.oracle, || {
        CollateralOracle::set_price(
            s.env.clone(),
            asset.clone(),
            price,
            s.env.ledger().timestamp(),
        );
    });
}

fn advance_time(s: &Setup, seconds: u64) {
    let mut ledger = s.env.ledger().get();
    ledger.timestamp = ledger.timestamp.checked_add(seconds).unwrap();
    s.env.ledger().set(ledger);
}

fn collateral_balance(s: &Setup, who: &Address) -> i128 {
    TokenClient::new(&s.env, &s.collateral).balance(who)
}

fn position(s: &Setup) -> BorrowPosition {
    s.client.get_borrow_position(&s.borrower, &s.pool_id)
}

fn health(s: &Setup) -> i128 {
    s.client.get_health_factor(&s.borrower, &s.pool_id)
}

/// The events this contract emitted in the last invocation.
fn contract_events(s: &Setup) -> std::vec::Vec<soroban_sdk::xdr::ContractEvent> {
    s.env
        .events()
        .all()
        .filter_by_contract(&s.contract)
        .events()
        .to_vec()
}

/// `who` was asked to authorise the last invocation.
fn was_authorised(s: &Setup, who: &Address) -> bool {
    s.env.auths().iter().any(|(address, _)| address == who)
}

// ─── add_collateral ──────────────────────────────────────────────────────────

#[test]
fn add_collateral_tops_up_without_borrowing() {
    let s = setup_position();
    let before_position = position(&s);
    let borrower_before = collateral_balance(&s, &s.borrower);
    let contract_before = collateral_balance(&s, &s.contract);
    let total_borrows_before = s.client.get_total_borrows(&s.pool_id);
    let amount = 300_000_000;

    let updated = s.client.add_collateral(&s.borrower, &s.pool_id, &amount);

    assert_eq!(updated.collateral_amount, COLLATERAL + amount);
    assert_eq!(position(&s).collateral_amount, COLLATERAL + amount);
    // Debt, interest basis and the borrow time are untouched.
    assert_eq!(updated.principal, before_position.principal);
    assert_eq!(updated.index_at_borrow, before_position.index_at_borrow);
    assert_eq!(updated.borrowed_at, before_position.borrowed_at);
    assert_eq!(s.client.get_total_borrows(&s.pool_id), total_borrows_before);
    // The contract's balance of the collateral asset moves by exactly `amount`.
    assert_eq!(
        collateral_balance(&s, &s.contract),
        contract_before + amount
    );
    assert_eq!(
        collateral_balance(&s, &s.borrower),
        borrower_before - amount
    );
    assert!(health(&s) > PRECISION * 16 / 10);
}

#[test]
fn add_collateral_emits_an_event_with_the_resulting_collateral() {
    let s = setup_position();
    let amount = 300_000_000;

    s.client.add_collateral(&s.borrower, &s.pool_id, &amount);

    let expected = CollateralAdded {
        pool_id: s.pool_id.clone(),
        borrower: s.borrower.clone(),
        amount,
        collateral_amount: COLLATERAL + amount,
    }
    .to_xdr(&s.env, &s.contract);
    assert_eq!(contract_events(&s), std::vec![expected]);
}

#[test]
fn add_collateral_lifts_an_underwater_position_so_liquidation_fails() {
    let s = setup_position();
    // Collateral falls to 0.5: value 1_000_000_000 against 1_000_000_000 of debt.
    set_price(&s, &s.collateral, PRECISION / 2);
    assert!(health(&s) < PRECISION, "the position starts underwater");

    // Doubling the collateral brings the health factor back above 1.0.
    s.client
        .add_collateral(&s.borrower, &s.pool_id, &COLLATERAL);
    assert!(health(&s) > PRECISION, "the top-up must lift the position");

    let liquidator = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.asset).mint(&liquidator, &DEBT);
    let attempt = s
        .client
        .try_liquidate(&liquidator, &s.pool_id, &s.borrower, &(DEBT / 2));
    assert!(
        attempt.is_err(),
        "liquidate must reject a position that is no longer underwater"
    );
    assert_eq!(position(&s).collateral_amount, 2 * COLLATERAL);
}

#[test]
fn add_collateral_works_while_the_contract_is_paused() {
    let s = setup_position();
    s.client.emergency_pause(&s.admin);
    let contract_before = collateral_balance(&s, &s.contract);

    let updated = s.client.add_collateral(&s.borrower, &s.pool_id, &1_000);

    assert_eq!(updated.collateral_amount, COLLATERAL + 1_000);
    assert_eq!(collateral_balance(&s, &s.contract), contract_before + 1_000);
}

#[test]
fn add_collateral_works_while_the_pool_is_paused() {
    let s = setup_position();
    s.client.pause_pool(&s.admin, &s.pool_id);

    let updated = s.client.add_collateral(&s.borrower, &s.pool_id, &1_000);

    assert_eq!(updated.collateral_amount, COLLATERAL + 1_000);
}

#[test]
fn add_collateral_needs_no_oracle_price() {
    let s = setup_position();
    // Make every price unusable: pricing would reject, a top-up must not care.
    s.client.set_oracle_config(&s.admin, &1_u64, &0_i128);
    advance_time(&s, 10_000);
    assert!(s
        .client
        .try_get_health_factor(&s.borrower, &s.pool_id)
        .is_err());

    let updated = s.client.add_collateral(&s.borrower, &s.pool_id, &1_000);

    assert_eq!(updated.collateral_amount, COLLATERAL + 1_000);
}

#[test]
fn add_collateral_rejects_a_missing_position() {
    let s = setup_empty();

    let result = s.client.try_add_collateral(&s.borrower, &s.pool_id, &1_000);

    assert!(matches!(result, Err(Ok(ContractError::PositionNotFound))));
    assert_eq!(collateral_balance(&s, &s.contract), 0);
}

#[test]
fn add_collateral_rejects_a_non_positive_amount() {
    let s = setup_position();

    for amount in [0_i128, -1, i128::MIN] {
        let result = s
            .client
            .try_add_collateral(&s.borrower, &s.pool_id, &amount);
        assert!(
            matches!(result, Err(Ok(ContractError::InvalidAmount))),
            "amount {amount} was not rejected"
        );
    }
    assert_eq!(position(&s).collateral_amount, COLLATERAL);
}

#[test]
fn add_collateral_overflow_is_a_typed_error() {
    let s = setup_position();
    let result = s
        .client
        .try_add_collateral(&s.borrower, &s.pool_id, &i128::MAX);

    assert!(matches!(result, Err(Ok(ContractError::BalanceOverflow))));
    assert_eq!(position(&s).collateral_amount, COLLATERAL);
}

#[test]
fn add_collateral_only_acts_on_the_callers_own_position() {
    let s = setup_position();
    let stranger = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.collateral).mint(&stranger, &1_000);

    // The position is keyed by the caller, so a stranger cannot top up (or touch)
    // someone else's position: they simply have none.
    let result = s.client.try_add_collateral(&stranger, &s.pool_id, &1_000);
    assert!(matches!(result, Err(Ok(ContractError::PositionNotFound))));
    assert_eq!(position(&s).collateral_amount, COLLATERAL);

    // And the borrower's own call requires the borrower's auth, and no one else's.
    s.client.add_collateral(&s.borrower, &s.pool_id, &1_000);
    assert!(was_authorised(&s, &s.borrower));
    assert!(!was_authorised(&s, &stranger));
}

// ─── withdraw_collateral ─────────────────────────────────────────────────────

#[test]
fn withdraw_collateral_releases_the_surplus() {
    let s = setup_position();
    let borrower_before = collateral_balance(&s, &s.borrower);
    let contract_before = collateral_balance(&s, &s.contract);
    let amount = 50_000_000;

    let updated = s
        .client
        .withdraw_collateral(&s.borrower, &s.pool_id, &amount);
    // `auths()` reflects the last invocation only, so read it before any view.
    let authorised = was_authorised(&s, &s.borrower);

    assert_eq!(updated.collateral_amount, COLLATERAL - amount);
    assert_eq!(position(&s).collateral_amount, COLLATERAL - amount);
    assert_eq!(updated.principal, DEBT);
    assert_eq!(
        collateral_balance(&s, &s.contract),
        contract_before - amount
    );
    assert_eq!(
        collateral_balance(&s, &s.borrower),
        borrower_before + amount
    );
    assert!(authorised);
    assert!(health(&s) >= PRECISION * 15 / 10);
}

#[test]
fn withdraw_collateral_emits_an_event_with_the_resulting_collateral() {
    let s = setup_position();
    let amount = 50_000_000;

    s.client
        .withdraw_collateral(&s.borrower, &s.pool_id, &amount);

    let expected = CollateralWithdrawn {
        pool_id: s.pool_id.clone(),
        borrower: s.borrower.clone(),
        amount,
        collateral_amount: COLLATERAL - amount,
    }
    .to_xdr(&s.env, &s.contract);
    assert_eq!(contract_events(&s), std::vec![expected]);
}

#[test]
fn withdraw_collateral_succeeds_exactly_at_the_health_factor_limit() {
    let s = setup_position();
    let amount = COLLATERAL - MIN_COLLATERAL;

    let updated = s
        .client
        .withdraw_collateral(&s.borrower, &s.pool_id, &amount);

    assert_eq!(updated.collateral_amount, MIN_COLLATERAL);
    assert_eq!(health(&s), PRECISION * 15 / 10);
}

#[test]
fn withdraw_collateral_one_unit_beyond_the_limit_is_rejected() {
    let s = setup_position();
    let contract_before = collateral_balance(&s, &s.contract);
    let amount = COLLATERAL - MIN_COLLATERAL + 1;

    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &amount);

    assert!(matches!(result, Err(Ok(ContractError::HealthFactorTooLow))));
    // The rejection leaves the position and the balances untouched.
    assert_eq!(position(&s).collateral_amount, COLLATERAL);
    assert_eq!(collateral_balance(&s, &s.contract), contract_before);
}

#[test]
fn withdraw_collateral_enforces_the_collateral_factor_limit() {
    // A 50% collateral factor binds before the 1.5 health factor does: the debt
    // may not exceed half the collateral value, i.e. collateral >= 2_000_000_000.
    let s = setup_empty();
    let pool_id = String::from_str(&s.env, "TIGHT-POOL");
    create_pool(
        &s.env,
        &s.client,
        &s.admin,
        &pool_id,
        &s.asset,
        500_000_000_000_000_000,
        900_000_000_000_000_000,
    );
    s.client
        .allow_pool_collateral(&s.admin, &pool_id, &s.collateral);
    fund_pool(&s, &pool_id);
    s.client
        .borrow(&s.borrower, &pool_id, &DEBT, &s.collateral, &2_500_000_000);

    // Exactly at the limit: debt value 1_000_000_000 == 50% of 2_000_000_000.
    let at_limit = s
        .client
        .withdraw_collateral(&s.borrower, &pool_id, &500_000_000);
    assert_eq!(at_limit.collateral_amount, 2_000_000_000);

    // One more unit and the debt exceeds the collateral factor limit, even
    // though the health factor (about 1.8) is still above the minimum.
    let beyond = s.client.try_withdraw_collateral(&s.borrower, &pool_id, &1);
    assert!(matches!(
        beyond,
        Err(Ok(ContractError::CollateralFactorExceeded))
    ));
    assert_eq!(
        s.client
            .get_borrow_position(&s.borrower, &pool_id)
            .collateral_amount,
        2_000_000_000
    );
}

#[test]
fn withdrawing_all_collateral_with_debt_outstanding_always_fails() {
    let s = setup_position();

    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &COLLATERAL);

    assert!(matches!(
        result,
        Err(Ok(ContractError::CollateralFactorExceeded))
    ));
    assert_eq!(position(&s).collateral_amount, COLLATERAL);

    // Even with a collateral asset priced absurdly high.
    set_price(&s, &s.collateral, 1_000_000 * PRECISION);
    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &COLLATERAL);
    assert!(matches!(
        result,
        Err(Ok(ContractError::CollateralFactorExceeded))
    ));
}

#[test]
fn withdraw_collateral_rejects_more_than_the_position_holds() {
    let s = setup_position();

    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &(COLLATERAL + 1));

    assert!(matches!(
        result,
        Err(Ok(ContractError::InsufficientCollateral))
    ));
}

#[test]
fn withdraw_collateral_rejects_a_non_positive_amount() {
    let s = setup_position();

    for amount in [0_i128, -1] {
        let result = s
            .client
            .try_withdraw_collateral(&s.borrower, &s.pool_id, &amount);
        assert!(
            matches!(result, Err(Ok(ContractError::InvalidAmount))),
            "amount {amount} was not rejected"
        );
    }
}

#[test]
fn withdraw_collateral_rejects_a_stale_price() {
    let s = setup_position();
    s.client.set_oracle_config(&s.admin, &100_u64, &0_i128);
    advance_time(&s, 1_000);

    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &1_000);

    assert!(matches!(result, Err(Ok(ContractError::StalePrice))));
    assert_eq!(position(&s).collateral_amount, COLLATERAL);
}

#[test]
fn withdraw_collateral_rejects_a_guarded_out_price() {
    let s = setup_position();
    // A floor above the collateral price rejects it as below the minimum.
    s.client
        .set_oracle_config(&s.admin, &u64::MAX, &(2 * PRECISION));

    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &1_000);

    assert!(matches!(result, Err(Ok(ContractError::PriceBelowFloor))));
    assert_eq!(position(&s).collateral_amount, COLLATERAL);
}

#[test]
fn withdraw_collateral_is_blocked_by_the_global_pause() {
    let s = setup_position();
    s.client.emergency_pause(&s.admin);

    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &1_000);

    assert!(matches!(result, Err(Ok(ContractError::ContractPaused))));
}

#[test]
fn withdraw_collateral_is_blocked_by_the_pool_pause() {
    let s = setup_position();
    s.client.pause_pool(&s.admin, &s.pool_id);

    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &1_000);

    assert!(matches!(result, Err(Ok(ContractError::ContractPaused))));
}

#[test]
fn withdraw_collateral_counts_the_interest_accrued_so_far() {
    // Start at exactly the minimum health factor.
    let s = setup_empty();
    s.client.borrow(
        &s.borrower,
        &s.pool_id,
        &DEBT,
        &s.collateral,
        &MIN_COLLATERAL,
    );
    assert_eq!(health(&s), PRECISION * 15 / 10);
    let total_borrows_before = s.client.get_total_borrows(&s.pool_id);

    advance_time(&s, SECONDS_PER_YEAR);
    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &1);

    // Interest has raised the debt, so there is no surplus to withdraw. The
    // rejection reverts the accrual along with everything else.
    assert!(matches!(result, Err(Ok(ContractError::HealthFactorTooLow))));
    assert_eq!(position(&s).collateral_amount, MIN_COLLATERAL);
    s.client.accrue_interest(&s.pool_id);
    assert!(s.client.get_total_borrows(&s.pool_id) > total_borrows_before);
}

#[test]
fn withdraw_collateral_rejects_a_missing_position() {
    let s = setup_empty();

    let result = s
        .client
        .try_withdraw_collateral(&s.borrower, &s.pool_id, &1_000);

    assert!(matches!(result, Err(Ok(ContractError::PositionNotFound))));
}

#[test]
fn withdraw_collateral_only_acts_on_the_callers_own_position() {
    let s = setup_position();
    let stranger = Address::generate(&s.env);

    let result = s
        .client
        .try_withdraw_collateral(&stranger, &s.pool_id, &1_000);

    assert!(matches!(result, Err(Ok(ContractError::PositionNotFound))));
    assert_eq!(position(&s).collateral_amount, COLLATERAL);
    assert_eq!(collateral_balance(&s, &stranger), 0);
}

// ─── repay ───────────────────────────────────────────────────────────────────

#[test]
fn partial_repay_keeps_all_collateral_and_raises_the_health_factor() {
    let s = setup_position();
    let before = health(&s);
    let borrower_collateral = collateral_balance(&s, &s.borrower);
    let contract_collateral = collateral_balance(&s, &s.contract);
    StellarAssetClient::new(&s.env, &s.asset).mint(&s.borrower, &DEBT);

    let after_position = s.client.repay(&s.borrower, &s.pool_id, &(DEBT / 2));
    // `events()` reflects the last invocation only, so read it before any view.
    let emitted = contract_events(&s);

    assert_eq!(after_position.principal, DEBT / 2);
    assert_eq!(after_position.collateral_amount, COLLATERAL);
    assert_eq!(collateral_balance(&s, &s.borrower), borrower_collateral);
    assert_eq!(collateral_balance(&s, &s.contract), contract_collateral);
    // Half the debt against the same collateral doubles the health factor.
    assert_eq!(health(&s), 2 * before);

    let expected = Repay {
        pool_id: s.pool_id.clone(),
        borrower: s.borrower.clone(),
        amount: DEBT / 2,
        remaining_debt: DEBT / 2,
        collateral_released: 0,
    }
    .to_xdr(&s.env, &s.contract);
    assert_eq!(emitted, std::vec![expected]);
}

#[test]
fn partial_repay_can_pull_a_position_out_of_liquidation() {
    let s = setup_position();
    set_price(&s, &s.collateral, PRECISION * 6 / 10);
    assert!(health(&s) < PRECISION);
    StellarAssetClient::new(&s.env, &s.asset).mint(&s.borrower, &DEBT);

    s.client.repay(&s.borrower, &s.pool_id, &(DEBT / 2));

    assert!(health(&s) > PRECISION);
}

#[test]
fn full_repay_still_returns_all_collateral() {
    let s = setup_position();
    let borrower_before = collateral_balance(&s, &s.borrower);
    StellarAssetClient::new(&s.env, &s.asset).mint(&s.borrower, &DEBT);

    let closed = s.client.repay(&s.borrower, &s.pool_id, &DEBT);
    let emitted = contract_events(&s);

    assert_eq!(closed.principal, 0);
    assert_eq!(closed.collateral_amount, 0);
    assert_eq!(
        collateral_balance(&s, &s.borrower),
        borrower_before + COLLATERAL
    );
    assert_eq!(collateral_balance(&s, &s.contract), 0);

    let expected = Repay {
        pool_id: s.pool_id.clone(),
        borrower: s.borrower.clone(),
        amount: DEBT,
        remaining_debt: 0,
        collateral_released: COLLATERAL,
    }
    .to_xdr(&s.env, &s.contract);
    assert_eq!(emitted, std::vec![expected]);
}

#[test]
fn a_top_up_then_a_partial_repay_then_a_withdrawal_round_trips() {
    let s = setup_position();
    StellarAssetClient::new(&s.env, &s.asset).mint(&s.borrower, &DEBT);

    s.client
        .add_collateral(&s.borrower, &s.pool_id, &100_000_000);
    s.client.repay(&s.borrower, &s.pool_id, &(DEBT / 2));
    // With half the debt, the position needs only 937_500_000 of collateral.
    let freed = COLLATERAL + 100_000_000 - 937_500_000;
    let updated = s
        .client
        .withdraw_collateral(&s.borrower, &s.pool_id, &freed);

    assert_eq!(updated.collateral_amount, 937_500_000);
    assert_eq!(health(&s), PRECISION * 15 / 10);
}
