//! TTL policy for the share ledger and the contract instance.
//!
//! Persistent and instance entries on Soroban expire unless their TTL is
//! extended; an expired entry is archived and every transaction that touches
//! it must restore it first. The share ledger (`ShareBalance`, `TotalShares`
//! and `Allowance`) says who owns each property, and the instance carries the
//! admin, roles, pause state, oracle configuration and the investor registry,
//! so neither may lapse for lack of activity on some other part of the
//! contract.
//!
//! This is the single TTL policy for the share ledger: the constants and
//! helpers below are the only place those TTL values are defined.
//! `storage::shares` extends every ledger entry it reads or writes, and
//! `lib.rs` extends the instance from every state-changing entry point.
//!
//! At ~5 s per ledger there are 17_280 ledgers per day. An entry is refreshed
//! when its remaining TTL drops below ~30 days and is then extended to ~180
//! days (the same policy as `pilot-whitelist`), so operators do not need a
//! periodic bump transaction.
//!
//! Property metadata and the lending storage keep their own windows
//! (`property_bump`, `lending_bump`); this module does not change them.

use soroban_sdk::{Env, IntoVal, Val};

/// ~5 s per ledger, so 17_280 ledgers per day.
const LEDGERS_PER_DAY: u32 = 17_280;

/// Minimum remaining TTL, in ledgers, before an entry is extended (~30 days).
pub const TTL_THRESHOLD: u32 = 30 * LEDGERS_PER_DAY;

/// TTL, in ledgers, that entries are extended to (~180 days).
pub const TTL_EXTEND_TO: u32 = 180 * LEDGERS_PER_DAY;

/// Extend the contract instance TTL. Called by every state-changing entry
/// point so admin, roles, pause state, oracle configuration and the investor
/// registry never expire.
pub fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Extend a persistent entry's TTL. `extend_ttl` fails on a missing key, so
/// the entry is only extended when it exists. A removed key (a zero balance or
/// zero allowance) is therefore never extended.
pub fn extend_persistent<K: IntoVal<Env, Val>>(env: &Env, key: &K) {
    if env.storage().persistent().has(key) {
        env.storage()
            .persistent()
            .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}
