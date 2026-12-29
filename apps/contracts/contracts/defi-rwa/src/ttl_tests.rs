//! TTL tests for the share ledger and the contract instance.
//!
//! The ledger is advanced with `set_sequence_number` and the remaining TTL is
//! read back with `get_ttl`, so these tests prove that entries touched by a
//! call are re-armed (not merely that the call succeeds).

use crate::ttl::{TTL_EXTEND_TO, TTL_THRESHOLD};
use crate::{PropertyTokenContract, PropertyTokenContractClient, StorageKey};
use soroban_sdk::{
    testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, Ledger as _,
    },
    Address, Env,
};

const PROPERTY_ID: u64 = 7;

/// The ledger `MIN_PERSISTENT` default of the test environment (~4096): an
/// entry that nothing extends is archived long before this sequence.
const PAST_DEFAULT_TTL: u32 = 100_000;

struct Setup<'a> {
    env: Env,
    contract: Address,
    admin: Address,
    alice: Address,
    bob: Address,
    client: PropertyTokenContractClient<'a>,
}

fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract = env.register(PropertyTokenContract, (&admin,));
    let client = PropertyTokenContractClient::new(&env, &contract);
    crate::test::list_property_for_shares(
        &client,
        &admin,
        PROPERTY_ID,
        100_000,
        &Address::generate(&env),
    );
    Setup {
        alice: Address::generate(&env),
        bob: Address::generate(&env),
        env,
        contract,
        admin,
        client,
    }
}

fn refresh_listing(s: &Setup) {
    s.env.as_contract(&s.contract, || {
        use crate::storage::property::{self, PropertyMetadata};
        let metadata = PropertyMetadata::load(&s.env, PROPERTY_ID).unwrap();
        metadata.save(&s.env);
        property::set_verified(&s.env, PROPERTY_ID, true);
        property::set_available_shares(&s.env, PROPERTY_ID, 100_000);
        property::set_price_per_share(&s.env, PROPERTY_ID, 1_000_000);
        property::set_payment_token(&s.env, PROPERTY_ID, &Address::generate(&s.env));
    });
}

fn persistent_ttl(s: &Setup, key: &StorageKey) -> u32 {
    s.env
        .as_contract(&s.contract, || s.env.storage().persistent().get_ttl(key))
}

fn instance_ttl(s: &Setup) -> u32 {
    s.env
        .as_contract(&s.contract, || s.env.storage().instance().get_ttl())
}

fn has_persistent(s: &Setup, key: &StorageKey) -> bool {
    s.env
        .as_contract(&s.contract, || s.env.storage().persistent().has(key))
}

fn balance_key(owner: &Address) -> StorageKey {
    StorageKey::ShareBalance(PROPERTY_ID, owner.clone())
}

fn allowance_key(owner: &Address, spender: &Address) -> StorageKey {
    StorageKey::Allowance(PROPERTY_ID, owner.clone(), spender.clone())
}

/// A ledger sequence where entries written at sequence 0 are inside the
/// extension threshold (so any touch must re-arm them) but still alive.
fn near_expiry_sequence() -> u32 {
    TTL_EXTEND_TO - TTL_THRESHOLD + 10
}

// ───────────────────────────────────────────────
// Writes extend the share ledger
// ───────────────────────────────────────────────

#[test]
fn mint_extends_balance_and_total_shares() {
    let s = setup();
    s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &100);

    assert_eq!(persistent_ttl(&s, &balance_key(&s.alice)), TTL_EXTEND_TO);
    assert_eq!(
        persistent_ttl(&s, &StorageKey::TotalShares(PROPERTY_ID)),
        TTL_EXTEND_TO
    );
}

#[test]
fn approve_extends_allowance() {
    let s = setup();
    s.client.approve(&s.alice, &s.bob, &PROPERTY_ID, &50);

    assert_eq!(
        persistent_ttl(&s, &allowance_key(&s.alice, &s.bob)),
        TTL_EXTEND_TO
    );
}

#[test]
fn transfer_extends_both_balances_and_the_allowance_it_spends() {
    let s = setup();
    s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &100);
    s.client.approve(&s.alice, &s.bob, &PROPERTY_ID, &60);

    s.env.ledger().set_sequence_number(near_expiry_sequence());
    s.client
        .transfer_from(&s.bob, &s.alice, &s.bob, &PROPERTY_ID, &40);

    // Everything the call touched was re-armed from the new sequence.
    assert_eq!(persistent_ttl(&s, &balance_key(&s.alice)), TTL_EXTEND_TO);
    assert_eq!(persistent_ttl(&s, &balance_key(&s.bob)), TTL_EXTEND_TO);
    assert_eq!(
        persistent_ttl(&s, &allowance_key(&s.alice, &s.bob)),
        TTL_EXTEND_TO
    );
}

// ───────────────────────────────────────────────
// Entries stay live past the default TTL
// ───────────────────────────────────────────────

#[test]
fn entries_touched_by_a_call_survive_past_the_default_ttl() {
    let s = setup();
    s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &100);
    s.client.approve(&s.alice, &s.bob, &PROPERTY_ID, &50);

    s.env.ledger().set_sequence_number(PAST_DEFAULT_TTL);

    // The default TTL (~4096 ledgers) is long gone, but the extended window is
    // still counting down from the write.
    let remaining = TTL_EXTEND_TO - PAST_DEFAULT_TTL;
    assert_eq!(persistent_ttl(&s, &balance_key(&s.alice)), remaining);
    assert_eq!(
        persistent_ttl(&s, &StorageKey::TotalShares(PROPERTY_ID)),
        remaining
    );
    assert_eq!(
        persistent_ttl(&s, &allowance_key(&s.alice, &s.bob)),
        remaining
    );

    assert_eq!(s.client.get_balance(&PROPERTY_ID, &s.alice), 100);
    assert_eq!(s.client.get_total_shares(&PROPERTY_ID), 100);
    assert_eq!(s.client.get_allowance(&PROPERTY_ID, &s.alice, &s.bob), 50);

    // And the ledger still works on them.
    s.client
        .transfer_shares(&s.alice, &s.bob, &PROPERTY_ID, &10);
    assert_eq!(s.client.get_balance(&PROPERTY_ID, &s.bob), 10);
}

// ───────────────────────────────────────────────
// Reads extend too
// ───────────────────────────────────────────────

#[test]
fn reads_extend_existing_entries() {
    let s = setup();
    s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &100);
    s.client.approve(&s.alice, &s.bob, &PROPERTY_ID, &50);

    s.env.ledger().set_sequence_number(near_expiry_sequence());
    assert!(persistent_ttl(&s, &balance_key(&s.alice)) < TTL_THRESHOLD);

    s.client.get_balance(&PROPERTY_ID, &s.alice);
    s.client.get_total_shares(&PROPERTY_ID);
    s.client.get_allowance(&PROPERTY_ID, &s.alice, &s.bob);

    assert_eq!(persistent_ttl(&s, &balance_key(&s.alice)), TTL_EXTEND_TO);
    assert_eq!(
        persistent_ttl(&s, &StorageKey::TotalShares(PROPERTY_ID)),
        TTL_EXTEND_TO
    );
    assert_eq!(
        persistent_ttl(&s, &allowance_key(&s.alice, &s.bob)),
        TTL_EXTEND_TO
    );
}

#[test]
fn an_entry_that_is_still_fresh_is_not_extended() {
    let s = setup();
    s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &100);

    // One ledger in: remaining TTL is far above the threshold, so a read
    // leaves the entry alone (the TTL just counts down).
    s.env.ledger().set_sequence_number(1);
    s.client.get_balance(&PROPERTY_ID, &s.alice);

    assert_eq!(
        persistent_ttl(&s, &balance_key(&s.alice)),
        TTL_EXTEND_TO - 1
    );
}

// ───────────────────────────────────────────────
// Zero balances and allowances are removed, never extended
// ───────────────────────────────────────────────

#[test]
fn a_balance_set_to_zero_is_removed_and_not_extended() {
    let s = setup();
    s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &100);
    assert!(has_persistent(&s, &balance_key(&s.alice)));

    // Burning everything removes the entry; extending a removed key would
    // trap, so this call succeeding is part of the assertion.
    s.client.burn_shares(&s.alice, &PROPERTY_ID, &100);
    assert!(!has_persistent(&s, &balance_key(&s.alice)));

    // Reading the removed balance returns 0 and does not recreate the entry.
    assert_eq!(s.client.get_balance(&PROPERTY_ID, &s.alice), 0);
    assert!(!has_persistent(&s, &balance_key(&s.alice)));
}

#[test]
fn a_full_transfer_removes_the_sender_entry_and_extends_the_recipient() {
    let s = setup();
    s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &100);

    s.client
        .transfer_shares(&s.alice, &s.bob, &PROPERTY_ID, &100);

    assert!(!has_persistent(&s, &balance_key(&s.alice)));
    assert_eq!(persistent_ttl(&s, &balance_key(&s.bob)), TTL_EXTEND_TO);
}

#[test]
fn an_allowance_set_to_zero_is_removed_and_not_extended() {
    let s = setup();
    s.client.approve(&s.alice, &s.bob, &PROPERTY_ID, &50);
    assert!(has_persistent(&s, &allowance_key(&s.alice, &s.bob)));

    s.client.approve(&s.alice, &s.bob, &PROPERTY_ID, &0);

    assert!(!has_persistent(&s, &allowance_key(&s.alice, &s.bob)));
    assert_eq!(s.client.get_allowance(&PROPERTY_ID, &s.alice, &s.bob), 0);
    assert!(!has_persistent(&s, &allowance_key(&s.alice, &s.bob)));
}

#[test]
fn a_fully_spent_allowance_is_removed() {
    let s = setup();
    s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &100);
    s.client.approve(&s.alice, &s.bob, &PROPERTY_ID, &40);

    s.client
        .transfer_from(&s.bob, &s.alice, &s.bob, &PROPERTY_ID, &40);

    assert!(!has_persistent(&s, &allowance_key(&s.alice, &s.bob)));
}

// ───────────────────────────────────────────────
// The instance is extended by state-changing entry points
// ───────────────────────────────────────────────

#[test]
fn state_changing_calls_extend_the_instance() {
    let s = setup();
    let registry = Address::generate(&s.env);

    // Each call runs inside the extension window, where the constructor-only
    // policy would have let the instance lapse, and must re-arm it.
    // The registry goes last among the calls that move shares: once set, the
    // registry check rejects recipients it has not approved.
    let calls: [(&str, &dyn Fn()); 6] = [
        ("mint_shares", &|| {
            refresh_listing(&s);
            s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &100)
        }),
        ("approve", &|| {
            s.client.approve(&s.alice, &s.bob, &PROPERTY_ID, &10)
        }),
        ("transfer_from", &|| {
            s.client
                .transfer_from(&s.bob, &s.alice, &s.bob, &PROPERTY_ID, &5)
        }),
        ("burn_shares", &|| {
            s.client.burn_shares(&s.alice, &PROPERTY_ID, &1)
        }),
        ("set_investor_registry", &|| {
            s.client.set_investor_registry(&s.admin, &registry)
        }),
        ("emergency_pause", &|| s.client.emergency_pause(&s.admin)),
    ];

    for (name, call) in calls {
        // Move to just inside the extension window: the instance is alive but
        // below the threshold, so only a touch from the call can re-arm it.
        let advance = instance_ttl(&s).saturating_sub(TTL_THRESHOLD) + 10;
        let sequence = s.env.ledger().sequence() + advance;
        s.env.ledger().set_sequence_number(sequence);
        assert!(instance_ttl(&s) < TTL_THRESHOLD, "{name}: precondition");

        call();

        assert_eq!(
            instance_ttl(&s),
            TTL_EXTEND_TO,
            "{name} did not extend the instance"
        );
    }
}

#[test]
fn the_instance_survives_far_past_the_constructor_window() {
    let s = setup();
    let near_expiry = instance_ttl(&s).saturating_sub(TTL_THRESHOLD) + 10;
    s.env.ledger().set_sequence_number(near_expiry);
    refresh_listing(&s);
    s.client.approve(&s.alice, &s.bob, &PROPERTY_ID, &1);
    s.env.ledger().set_sequence_number(near_expiry + 500_000);

    assert_eq!(instance_ttl(&s), TTL_EXTEND_TO - 500_000);

    // Admin, pause state and config are still readable: the instance is live.
    assert_eq!(s.client.get_investor_registry(), None);
    s.client.mint_shares(&s.admin, &PROPERTY_ID, &s.alice, &1);
}
