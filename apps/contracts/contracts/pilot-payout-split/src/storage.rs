use soroban_sdk::{contracttype, panic_with_error, Address, Env, String, Vec};

use crate::ttl::extend_persistent;
use crate::{Currency, EvidenceRecord, ExitRecord, PayoutError, SwapFailureRecord};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Admin,
    Operator,
    Ally,
    PlatformFeeRecipient,
    IncomeToken,
    Whitelist,
    UsdcToken,
    EurcToken,
    SwapRouter,
    Paused,
    Guard,
    Evidence(String),
    CurrencyPreference(Address),
    SwapFailures(String),
    Exit,
    /// USDC reserved in this contract for a holder whose EURC swap leg failed
    /// and who has not yet claimed it.
    ///
    /// Kept separate from the cycle record because a holder's reserve is
    /// cumulative across cycles and must be releasable in one call. It is only
    /// written on a failed leg, so a normal distribution adds no ledger keys.
    WithheldBalance(Address),
    /// Sum of every outstanding `WithheldBalance`. Instance storage, so it
    /// costs no additional footprint entry and lets `execute_distribution`
    /// prove it never spends another holder's reserved funds.
    TotalWithheld,
    /// Sum of unreleased rounding dust accumulated from integer division across
    /// distribution cycles. Instance storage, so reading or updating it adds
    /// no additional ledger footprint entries.
    TotalDust,
    PendingAdmin,
    PendingOperator,
    PendingAlly,
    PendingPlatformFeeRecipient,
    /// USDC reserved in this contract for a holder whose whitelist approval
    /// was revoked before a distribution cycle and who has not yet reclaimed
    /// it after re-approval.
    ///
    /// Kept separate from `WithheldBalance` (failed EURC swap legs) so
    /// compliance holds remain whitelist-gated on claim while swap-failure
    /// reserves stay unconditionally claimable. Only written when a revoked
    /// holder has a positive share, so normal distributions add no ledger keys.
    ComplianceHold(Address),
    /// Sum of every outstanding `ComplianceHold`. Instance storage, so it
    /// costs no additional footprint entry and lets `execute_distribution` and
    /// `release_dust` prove they never spend compliance-held funds.
    TotalComplianceHold,
}

pub struct Storage;

impl Storage {
    pub fn set_address(env: &Env, key: &DataKey, address: &Address) {
        env.storage().instance().set(key, address);
    }

    pub fn address(env: &Env, key: &DataKey) -> Option<Address> {
        env.storage().instance().get(key)
    }

    pub fn is_paused(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// The durable per-cycle record. Alongside the evidence and review
    /// lifecycle it now also carries the cycle's distribution summary and each
    /// holder's settlement outcome, so those facts are readable after the RPC
    /// event retention window without introducing any new ledger keys.
    pub fn evidence(env: &Env, cycle_id: &String) -> Option<EvidenceRecord> {
        let key = DataKey::Evidence(cycle_id.clone());
        extend_persistent(env, &key);
        env.storage().persistent().get(&key)
    }

    pub fn set_evidence(env: &Env, cycle_id: &String, record: &EvidenceRecord) {
        let key = DataKey::Evidence(cycle_id.clone());
        env.storage().persistent().set(&key, record);
        extend_persistent(env, &key);
    }

    /// Explicit settlement-currency preference of a single holder.
    /// Absence means USDC (the default), so existing holders are unaffected.
    pub fn currency_preference(env: &Env, holder: &Address) -> Option<Currency> {
        let key = DataKey::CurrencyPreference(holder.clone());
        extend_persistent(env, &key);
        env.storage().persistent().get(&key)
    }

    pub fn set_currency_preference(env: &Env, holder: &Address, currency: &Currency) {
        let key = DataKey::CurrencyPreference(holder.clone());
        env.storage().persistent().set(&key, currency);
        extend_persistent(env, &key);
    }

    /// On-chain record of swap legs rejected during a cycle's distribution.
    /// Persisted so a rejected leg is auditable rather than silent.
    pub fn swap_failures(env: &Env, cycle_id: &String) -> Vec<SwapFailureRecord> {
        let key = DataKey::SwapFailures(cycle_id.clone());
        extend_persistent(env, &key);
        env.storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(env))
    }

    pub fn push_swap_failure(env: &Env, cycle_id: &String, record: &SwapFailureRecord) {
        let mut failures = Self::swap_failures(env, cycle_id);
        failures.push_back(record.clone());
        let key = DataKey::SwapFailures(cycle_id.clone());
        env.storage().persistent().set(&key, &failures);
        extend_persistent(env, &key);
    }

    /// The terminal exit record, if the ally/property relationship has been
    /// permanently ended via `exit`. Absence means the pilot is still active.
    /// Stored in instance storage because it is a single contract-wide fact,
    /// set exactly once and never removed.
    pub fn exit_record(env: &Env) -> Option<ExitRecord> {
        env.storage().instance().get(&DataKey::Exit)
    }

    pub fn set_exit_record(env: &Env, record: &ExitRecord) {
        env.storage().instance().set(&DataKey::Exit, record);
    }

    /// USDC currently reserved for a holder after a failed EURC swap leg.
    pub fn withheld_balance(env: &Env, holder: &Address) -> i128 {
        let key = DataKey::WithheldBalance(holder.clone());
        extend_persistent(env, &key);
        env.storage().persistent().get(&key).unwrap_or(0)
    }

    pub fn set_withheld_balance(env: &Env, holder: &Address, amount: i128) {
        let key = DataKey::WithheldBalance(holder.clone());
        env.storage().persistent().set(&key, &amount);
        extend_persistent(env, &key);
    }

    /// Adds a cycle's withheld share to a holder's reserved balance.
    pub fn add_withheld(env: &Env, holder: &Address, amount: i128) {
        let updated = Self::withheld_balance(env, holder)
            .checked_add(amount)
            .unwrap_or_else(|| panic_with_error!(env, PayoutError::ArithmeticOverflow));
        Self::set_withheld_balance(env, holder, updated);
    }

    /// Returns the holder's reserved balance and clears it in the same call,
    /// so a re-entrant or repeated claim can never release the same USDC twice.
    pub fn take_withheld(env: &Env, holder: &Address) -> i128 {
        let amount = Self::withheld_balance(env, holder);
        if amount > 0 {
            Self::set_withheld_balance(env, holder, 0);
        }
        amount
    }

    /// Sum of every outstanding holder reserve. Stored in instance storage so
    /// `execute_distribution` can read it without touching each holder.
    pub fn total_withheld(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalWithheld)
            .unwrap_or(0)
    }

    pub fn set_total_withheld(env: &Env, amount: i128) {
        env.storage()
            .instance()
            .set(&DataKey::TotalWithheld, &amount);
    }

    /// USDC currently held in compliance reserve for a revoked holder.
    pub fn compliance_hold_balance(env: &Env, holder: &Address) -> i128 {
        let key = DataKey::ComplianceHold(holder.clone());
        extend_persistent(env, &key);
        env.storage().persistent().get(&key).unwrap_or(0)
    }

    pub fn set_compliance_hold_balance(env: &Env, holder: &Address, amount: i128) {
        let key = DataKey::ComplianceHold(holder.clone());
        env.storage().persistent().set(&key, &amount);
        extend_persistent(env, &key);
    }

    /// Adds a cycle's compliance-held share to a holder's reserved balance.
    pub fn add_compliance_hold(env: &Env, holder: &Address, amount: i128) {
        let updated = Self::compliance_hold_balance(env, holder)
            .checked_add(amount)
            .unwrap_or_else(|| panic_with_error!(env, PayoutError::ArithmeticOverflow));
        Self::set_compliance_hold_balance(env, holder, updated);
    }

    /// Returns the holder's compliance-held balance and clears it in the same
    /// call, so a re-entrant or repeated claim can never release the same USDC
    /// twice.
    pub fn take_compliance_hold(env: &Env, holder: &Address) -> i128 {
        let amount = Self::compliance_hold_balance(env, holder);
        if amount > 0 {
            Self::set_compliance_hold_balance(env, holder, 0);
        }
        amount
    }

    /// Sum of every outstanding compliance hold across all holders. Stored in
    /// instance storage so `execute_distribution` and `release_dust` can read
    /// it without touching each holder.
    pub fn total_compliance_hold(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalComplianceHold)
            .unwrap_or(0)
    }

    pub fn set_total_compliance_hold(env: &Env, amount: i128) {
        env.storage()
            .instance()
            .set(&DataKey::TotalComplianceHold, &amount);
    }

    /// Sum of unreleased rounding dust across all distribution cycles.
    pub fn total_dust(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalDust)
            .unwrap_or(0)
    }

    pub fn set_total_dust(env: &Env, amount: i128) {
        env.storage().instance().set(&DataKey::TotalDust, &amount);
    }

    /// Adds a cycle's rounding dust to the accumulated running total.
    pub fn add_dust(env: &Env, amount: i128) {
        let updated = Self::total_dust(env)
            .checked_add(amount)
            .unwrap_or_else(|| panic_with_error!(env, PayoutError::ArithmeticOverflow));
        Self::set_total_dust(env, updated);
    }

    /// Deducts released dust from the accumulated running total.
    pub fn sub_dust(env: &Env, amount: i128) {
        let current = Self::total_dust(env);
        let updated = current
            .checked_sub(amount)
            .unwrap_or_else(|| panic_with_error!(env, PayoutError::ArithmeticOverflow));
        Self::set_total_dust(env, updated);
    }

    /// The address named by the current admin as the next admin, if a
    /// transfer is in progress. Cleared on accept or cancel.
    pub fn pending_admin(env: &Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    pub fn set_pending_admin(env: &Env, pending: &Address) {
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, pending);
    }

    pub fn clear_pending_admin(env: &Env) {
        env.storage().instance().remove(&DataKey::PendingAdmin);
    }

    pub fn pending_operator(env: &Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingOperator)
    }

    pub fn set_pending_operator(env: &Env, pending: &Address) {
        env.storage()
            .instance()
            .set(&DataKey::PendingOperator, pending);
    }

    pub fn clear_pending_operator(env: &Env) {
        env.storage().instance().remove(&DataKey::PendingOperator);
    }

    pub fn pending_ally(env: &Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAlly)
    }

    pub fn set_pending_ally(env: &Env, pending: &Address) {
        env.storage().instance().set(&DataKey::PendingAlly, pending);
    }

    pub fn clear_pending_ally(env: &Env) {
        env.storage().instance().remove(&DataKey::PendingAlly);
    }

    pub fn pending_platform_fee_recipient(env: &Env) -> Option<Address> {
        env.storage()
            .instance()
            .get(&DataKey::PendingPlatformFeeRecipient)
    }

    pub fn set_pending_platform_fee_recipient(env: &Env, pending: &Address) {
        env.storage()
            .instance()
            .set(&DataKey::PendingPlatformFeeRecipient, pending);
    }

    pub fn clear_pending_platform_fee_recipient(env: &Env) {
        env.storage()
            .instance()
            .remove(&DataKey::PendingPlatformFeeRecipient);
    }
}
