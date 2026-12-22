//! Tests for the per-pool collateral allowlist (issue #1490).

extern crate std;

use super::*;
use crate::oracle_types::{Asset, PriceData};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _},
    token::{StellarAssetClient, TokenClient},
    xdr, Address, Env, String, Symbol, TryFromVal, Val,
};

const DEBT: i128 = 1_000_000_000;
const COLLATERAL: i128 = 2_000_000_000;
const LIQUIDITY: i128 = 10_000_000_000;

#[contract]
struct AllowlistOracle;

#[contractimpl]
impl AllowlistOracle {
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
    other_collateral: Address,
    pool_id: String,
    borrower: Address,
}

fn set_price(env: &Env, oracle: &Address, asset: &Address, price: i128) {
    env.as_contract(oracle, || {
        AllowlistOracle::set_price(env.clone(), asset.clone(), price, env.ledger().timestamp());
    });
}

fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract = env.register(PropertyTokenContract, (&admin,));
    let client = PropertyTokenContractClient::new(&env, &contract);
    let oracle = env.register(AllowlistOracle, ());

    let asset = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address()
        .clone();
    let collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address()
        .clone();
    let other_collateral = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address()
        .clone();
    let pool_id = String::from_str(&env, "ALLOWLIST-POOL");

    client.create_pool(
        &admin,
        &pool_id,
        &String::from_str(&env, "Allowlist Pool"),
        &String::from_str(&env, "USD"),
        &asset,
        &750_000_000_000_000_000_i128,
        &800_000_000_000_000_000_i128,
        &50_000_000_000_000_000_i128,
        &500_000_000_000_000_000_i128,
        &1000_u32,
    );
    client.set_oracle(&oracle, &admin);
    client.set_oracle_config(&admin, &u64::MAX, &0_i128);

    set_price(&env, &oracle, &asset, PRECISION);
    set_price(&env, &oracle, &collateral, PRECISION);
    set_price(&env, &oracle, &other_collateral, PRECISION);

    let depositor = Address::generate(&env);
    StellarAssetClient::new(&env, &asset).mint(&depositor, &LIQUIDITY);
    client.deposit(&depositor, &pool_id, &LIQUIDITY);

    let borrower = Address::generate(&env);
    StellarAssetClient::new(&env, &collateral).mint(&borrower, &(4 * COLLATERAL));
    StellarAssetClient::new(&env, &other_collateral).mint(&borrower, &(4 * COLLATERAL));
    StellarAssetClient::new(&env, &asset).mint(&borrower, &(4 * COLLATERAL));

    Setup {
        env,
        admin,
        contract,
        client,
        oracle,
        asset,
        collateral,
        other_collateral,
        pool_id,
        borrower,
    }
}

fn collect_allowlist_events(
    env: &Env,
    contract: &Address,
) -> std::vec::Vec<PoolCollateralAllowlistEvent> {
    env.events()
        .all()
        .filter_by_contract(contract)
        .events()
        .iter()
        .filter_map(|event| {
            let xdr::ContractEventBody::V0(body) = &event.body;
            let topic = Val::try_from_val(env, body.topics.first()?).ok()?;
            let topic = Symbol::try_from_val(env, &topic).ok()?;
            if topic != symbol_short!("col_allow") {
                return None;
            }
            let data = Val::try_from_val(env, &body.data).ok()?;
            PoolCollateralAllowlistEvent::try_from_val(env, &data).ok()
        })
        .collect()
}

#[test]
fn empty_allowlist_rejects_borrow_without_token_transfers() {
    let s = setup();
    assert_eq!(s.client.get_pool_collateral_allowlist(&s.pool_id).len(), 0);

    let col_token = TokenClient::new(&s.env, &s.collateral);
    let pool_token = TokenClient::new(&s.env, &s.asset);
    let borrower_col_before = col_token.balance(&s.borrower);
    let contract_col_before = col_token.balance(&s.contract);
    let borrower_pool_before = pool_token.balance(&s.borrower);
    let contract_pool_before = pool_token.balance(&s.contract);

    let res = s
        .client
        .try_borrow(&s.borrower, &s.pool_id, &DEBT, &s.collateral, &COLLATERAL);
    assert!(matches!(res, Err(Ok(ContractError::CollateralNotAllowed))));

    assert_eq!(col_token.balance(&s.borrower), borrower_col_before);
    assert_eq!(col_token.balance(&s.contract), contract_col_before);
    assert_eq!(pool_token.balance(&s.borrower), borrower_pool_before);
    assert_eq!(pool_token.balance(&s.contract), contract_pool_before);
    assert_eq!(s.client.get_total_borrows(&s.pool_id), 0);
}

#[test]
fn unlisted_asset_rejected_even_when_other_assets_are_listed() {
    let s = setup();
    s.client
        .allow_pool_collateral(&s.admin, &s.pool_id, &s.collateral);

    let other_token = TokenClient::new(&s.env, &s.other_collateral);
    let borrower_before = other_token.balance(&s.borrower);

    let res = s.client.try_borrow(
        &s.borrower,
        &s.pool_id,
        &DEBT,
        &s.other_collateral,
        &COLLATERAL,
    );
    assert!(matches!(res, Err(Ok(ContractError::CollateralNotAllowed))));
    assert_eq!(other_token.balance(&s.borrower), borrower_before);
}

#[test]
fn listed_asset_accepted_for_new_and_additional_borrow() {
    let s = setup();
    s.client
        .allow_pool_collateral(&s.admin, &s.pool_id, &s.collateral);

    let pos1 = s
        .client
        .borrow(&s.borrower, &s.pool_id, &DEBT, &s.collateral, &COLLATERAL);
    assert_eq!(pos1.principal, DEBT);
    assert_eq!(pos1.collateral_amount, COLLATERAL);

    let pos2 = s.client.borrow(
        &s.borrower,
        &s.pool_id,
        &(DEBT / 2),
        &s.collateral,
        &COLLATERAL,
    );
    assert_eq!(pos2.principal, DEBT + DEBT / 2);
    assert_eq!(pos2.collateral_amount, 2 * COLLATERAL);
}

#[test]
fn pool_own_asset_accepted_when_listed_by_admin() {
    let s = setup();
    // Rejected before listing
    let blocked = s
        .client
        .try_borrow(&s.borrower, &s.pool_id, &DEBT, &s.asset, &COLLATERAL);
    assert!(matches!(
        blocked,
        Err(Ok(ContractError::CollateralNotAllowed))
    ));

    // Accepted once admin lists the pool's own asset
    s.client
        .allow_pool_collateral(&s.admin, &s.pool_id, &s.asset);
    let pos = s
        .client
        .borrow(&s.borrower, &s.pool_id, &DEBT, &s.asset, &COLLATERAL);
    assert_eq!(pos.collateral_asset, s.asset);
    assert_eq!(pos.principal, DEBT);
}

#[test]
fn disallowed_asset_blocks_new_and_additional_borrows_but_allows_repay_and_add_collateral() {
    let s = setup();
    s.client
        .allow_pool_collateral(&s.admin, &s.pool_id, &s.collateral);

    s.client
        .borrow(&s.borrower, &s.pool_id, &DEBT, &s.collateral, &COLLATERAL);

    // Admin removes the collateral asset
    s.client
        .disallow_pool_collateral(&s.admin, &s.pool_id, &s.collateral);
    assert_eq!(s.client.get_pool_collateral_allowlist(&s.pool_id).len(), 0);

    // Additional borrow on existing position is blocked
    let more = s.client.try_borrow(
        &s.borrower,
        &s.pool_id,
        &(DEBT / 2),
        &s.collateral,
        &COLLATERAL,
    );
    assert!(matches!(more, Err(Ok(ContractError::CollateralNotAllowed))));

    // New borrow by another user against the removed asset is blocked
    let other_borrower = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.collateral).mint(&other_borrower, &COLLATERAL);
    let new_borrow = s.client.try_borrow(
        &other_borrower,
        &s.pool_id,
        &DEBT,
        &s.collateral,
        &COLLATERAL,
    );
    assert!(matches!(
        new_borrow,
        Err(Ok(ContractError::CollateralNotAllowed))
    ));

    // Existing position can still add collateral and repay in full
    let after_add = s
        .client
        .add_collateral(&s.borrower, &s.pool_id, &500_000_000);
    assert_eq!(after_add.collateral_amount, COLLATERAL + 500_000_000);

    let after_partial = s.client.repay(&s.borrower, &s.pool_id, &(DEBT / 2));
    assert_eq!(after_partial.principal, DEBT / 2);

    let after_full = s.client.repay(&s.borrower, &s.pool_id, &(DEBT / 2));
    assert_eq!(after_full.principal, 0);
    assert_eq!(after_full.collateral_amount, 0);
}

#[test]
fn disallowed_asset_existing_position_remains_liquidatable() {
    let s = setup();
    s.client
        .allow_pool_collateral(&s.admin, &s.pool_id, &s.collateral);

    s.client
        .borrow(&s.borrower, &s.pool_id, &DEBT, &s.collateral, &COLLATERAL);

    // Remove collateral from allowlist
    s.client
        .disallow_pool_collateral(&s.admin, &s.pool_id, &s.collateral);

    // Price drops so the position becomes underwater (health factor < 1.0)
    set_price(&s.env, &s.oracle, &s.collateral, PRECISION / 2);
    let hf = s.client.get_health_factor(&s.borrower, &s.pool_id);
    assert!(hf < PRECISION);

    let liquidator = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.asset).mint(&liquidator, &DEBT);

    let remaining = s
        .client
        .liquidate(&liquidator, &s.pool_id, &s.borrower, &(DEBT / 2));
    assert_eq!(remaining.principal, DEBT / 2);
    assert!(TokenClient::new(&s.env, &s.collateral).balance(&liquidator) > 0);
}

#[test]
fn allowlist_enforces_max_capacity_and_frees_slot_on_remove() {
    let s = setup();
    let mut assets = std::vec::Vec::new();
    for _ in 0..MAX_POOL_COLLATERAL_ASSETS {
        let a = Address::generate(&s.env);
        s.client.allow_pool_collateral(&s.admin, &s.pool_id, &a);
        assets.push(a);
    }

    let list = s.client.get_pool_collateral_allowlist(&s.pool_id);
    assert_eq!(list.len(), MAX_POOL_COLLATERAL_ASSETS);

    // 21st asset fails with CollateralAllowlistFull
    let extra = Address::generate(&s.env);
    let full = s
        .client
        .try_allow_pool_collateral(&s.admin, &s.pool_id, &extra);
    assert!(matches!(
        full,
        Err(Ok(ContractError::CollateralAllowlistFull))
    ));

    // Removing one asset frees a slot
    s.client
        .disallow_pool_collateral(&s.admin, &s.pool_id, &assets[0]);
    assert_eq!(
        s.client.get_pool_collateral_allowlist(&s.pool_id).len(),
        MAX_POOL_COLLATERAL_ASSETS - 1
    );

    s.client.allow_pool_collateral(&s.admin, &s.pool_id, &extra);
    let final_list = s.client.get_pool_collateral_allowlist(&s.pool_id);
    assert_eq!(final_list.len(), MAX_POOL_COLLATERAL_ASSETS);
    assert!(final_list.contains(&extra));
    assert!(!final_list.contains(&assets[0]));
}

#[test]
fn duplicate_add_and_missing_remove_are_noops_and_events_match() {
    let s = setup();

    s.client
        .allow_pool_collateral(&s.admin, &s.pool_id, &s.collateral);
    let events_after_add = collect_allowlist_events(&s.env, &s.contract);
    assert_eq!(
        events_after_add,
        std::vec![PoolCollateralAllowlistEvent {
            pool_id: s.pool_id.clone(),
            asset: s.collateral.clone(),
            allowed: true,
        }]
    );

    // Duplicate add is a no-op (no duplicate entry, no event emitted)
    s.client
        .allow_pool_collateral(&s.admin, &s.pool_id, &s.collateral);
    assert!(collect_allowlist_events(&s.env, &s.contract).is_empty());

    let list = s.client.get_pool_collateral_allowlist(&s.pool_id);
    assert_eq!(list.len(), 1);
    assert_eq!(list.get(0).unwrap(), s.collateral);

    // Disallowing an asset that is not listed is a no-op (no event)
    s.client
        .disallow_pool_collateral(&s.admin, &s.pool_id, &s.other_collateral);
    assert!(collect_allowlist_events(&s.env, &s.contract).is_empty());

    // Disallowing the listed asset emits allowed: false
    s.client
        .disallow_pool_collateral(&s.admin, &s.pool_id, &s.collateral);
    let events_after_remove = collect_allowlist_events(&s.env, &s.contract);
    assert_eq!(
        events_after_remove,
        std::vec![PoolCollateralAllowlistEvent {
            pool_id: s.pool_id.clone(),
            asset: s.collateral.clone(),
            allowed: false,
        }]
    );
    assert_eq!(s.client.get_pool_collateral_allowlist(&s.pool_id).len(), 0);
}

#[test]
fn non_admin_cannot_allow_pool_collateral() {
    let s = setup();
    let stranger = Address::generate(&s.env);
    let err = s
        .client
        .try_allow_pool_collateral(&stranger, &s.pool_id, &s.collateral)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, ContractError::Unauthorized);
}

#[test]
fn non_admin_cannot_disallow_pool_collateral() {
    let s = setup();
    let stranger = Address::generate(&s.env);
    let err = s
        .client
        .try_disallow_pool_collateral(&stranger, &s.pool_id, &s.collateral)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, ContractError::Unauthorized);
}

#[test]
fn missing_pool_returns_pool_not_found_on_writes() {
    let s = setup();
    let unknown_pool = String::from_str(&s.env, "NO-SUCH-POOL");

    let add_res = s
        .client
        .try_allow_pool_collateral(&s.admin, &unknown_pool, &s.collateral);
    assert!(matches!(add_res, Err(Ok(ContractError::PoolNotFound))));

    let rem_res = s
        .client
        .try_disallow_pool_collateral(&s.admin, &unknown_pool, &s.collateral);
    assert!(matches!(rem_res, Err(Ok(ContractError::PoolNotFound))));

    // Read on missing pool returns empty vec
    assert_eq!(
        s.client.get_pool_collateral_allowlist(&unknown_pool).len(),
        0
    );
}
