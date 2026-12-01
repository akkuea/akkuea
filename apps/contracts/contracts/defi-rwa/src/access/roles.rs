use soroban_sdk::{contracttype, Address, Env};

use crate::storage::shares::shares_bump;

// Minimum seconds that must elapse between scheduling and executing recovery
pub const TIMELOCK_DURATION: u64 = 86_400; // 24 hours

#[derive(Debug, PartialEq, Clone)]
#[contracttype]
pub enum Role {
    // Full administrative privileges
    Admin,
    // Right to Pause/Resume Contracts
    Pauser,
    // Right to update oracle prices
    Oracle,
    // Right to verify property
    Verifier,
    // Right to execute liquidations
    Liquidator,
    // Right to initiate emergency pause
    EmergencyGuard,
}

#[derive(Clone)]
#[contracttype]
pub struct PendingRecoveryData {
    pub scheduled_by: Address,
    pub scheduled_at: u64,
    pub earliest_execution: u64,
}

#[derive(Clone)]
#[contracttype]
pub enum RoleKey {
    Admin,
    Paused,
    /// Per-member role flag: stored in persistent storage (#1411).
    /// Presence (= true) means the address holds the role.
    HasRole(Address, Role),
    PendingAdmin,
    PendingRecovery,
}

pub struct RoleStorage;

impl RoleStorage {
    /// Check whether `address` holds `role`.
    /// Uses a per-member persistent key - O(1) on every call.
    pub fn has_role(env: &Env, address: &Address, role: &Role) -> bool {
        let key = RoleKey::HasRole(address.clone(), role.clone());
        env.storage().persistent().get(&key).unwrap_or(false)
    }

    /// Grant `role` to `address`.
    ///
    /// Writes the per-member flag to persistent storage and extends its TTL
    /// so the role does not expire while the holder is active (#1411).
    pub fn grant_role(env: &Env, address: &Address, role: &Role) {
        let key = RoleKey::HasRole(address.clone(), role.clone());
        env.storage().persistent().set(&key, &true);
        env.storage().persistent().extend_ttl(
            &key,
            shares_bump::PERSISTENT_THRESHOLD,
            shares_bump::PERSISTENT_BUMP,
        );
    }

    /// Revoke `role` from `address`.
    pub fn revoke_role(env: &Env, address: &Address, role: &Role) {
        let key = RoleKey::HasRole(address.clone(), role.clone());
        env.storage().persistent().remove(&key);
    }
}
