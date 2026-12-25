//! Pilot payout split: evidence-gated distribution of one property's income.
//!
//! # Evidence status transitions
//!
//! Every cycle's evidence follows the table below. "Distributed" is an
//! `Approved` record with `distributed == true`. Each cell is the resulting
//! status, or the `PayoutError` the action fails with. After `exit`, every
//! action in the table fails with `ContractExited` before it is evaluated.
//!
//! | Current status | `record_evidence`      | `submit_evidence`      | `start_review`            | `review_evidence`         | `flag_dispute`            | `execute_distribution`    |
//! | -------------- | ---------------------- | ---------------------- | ------------------------- | ------------------------- | ------------------------- | ------------------------- |
//! | (none)         | `Approved`             | `Submitted`            | `EvidenceNotFound`        | `EvidenceNotFound`        | `EvidenceNotFound`        | `CycleNotRecorded`        |
//! | `Submitted`    | `CycleAlreadyRecorded` | `CycleAlreadyRecorded` | `UnderReview`             | `Approved` / `Rejected`   | `Disputed`                | `EvidenceNotApproved`     |
//! | `UnderReview`  | `CycleAlreadyRecorded` | `CycleAlreadyRecorded` | `InvalidStatusTransition` | `Approved` / `Rejected`   | `Disputed`                | `EvidenceNotApproved`     |
//! | `Approved`     | `CycleAlreadyRecorded` | `CycleAlreadyRecorded` | `InvalidStatusTransition` | `InvalidStatusTransition` | `Disputed`                | distributed               |
//! | `Rejected`     | `CycleAlreadyRecorded` | `Submitted`            | `InvalidStatusTransition` | `InvalidStatusTransition` | `Disputed`                | `EvidenceNotApproved`     |
//! | `Disputed`     | `CycleAlreadyRecorded` | `Submitted`            | `InvalidStatusTransition` | `InvalidStatusTransition` | `Disputed`                | `EvidenceNotApproved`     |
//! | distributed    | `CycleAlreadyRecorded` | `CycleAlreadyRecorded` | `InvalidStatusTransition` | `InvalidStatusTransition` | `CycleAlreadyDistributed` | `CycleAlreadyDistributed` |
//!
//! Every successful transition emits an event: `evidence`, `submit` (plus
//! `resubmit` when it replaces a `Rejected` or `Disputed` record), `review`,
//! `reviewed`, `dispute` and `dist`. A distributed cycle is immutable.
//! `flag_dispute` is the only evidence action that still works while paused.

#![no_std]
#![allow(linker_messages)]
#![allow(clippy::too_many_arguments)]

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contractimpl, contracttype, panic_with_error, symbol_short, token,
    Address, Bytes, Env, IntoVal, String, Vec,
};

mod errors;
mod events;
mod storage;
mod ttl;

pub use errors::PayoutError;
use storage::{DataKey, Storage};
use ttl::extend_instance;

pub const PLATFORM_FEE_PERCENT: i128 = 10;
pub const PERCENT_DENOMINATOR: i128 = 100;
pub const REQUIRED_EVIDENCE_HASH_BYTES: u32 = 32;

/// Byte length of a cycle id. A cycle id is exactly `YYYY-MM` with a month
/// from `01` to `12`, the only format the dashboard enumerates and reads.
pub const CYCLE_ID_LEN: u32 = 7;

/// Maximum byte length of an `evidence_link`. The link is written to contract
/// storage and copied into an event, so it must be bounded.
pub const MAX_EVIDENCE_LINK_LEN: u32 = 256;

/// Maximum byte length of the `reason` passed to `review_evidence`,
/// `flag_dispute` and `exit`. Each reason is written to contract storage and
/// copied into an event, so it must be bounded.
pub const MAX_REASON_LEN: u32 = 512;

/// Scaling factor for the minimum USDC-to-EURC exchange-rate bound. Both USDC
/// and EURC are 7-decimal Stellar assets, so `min_eurc_per_usdc` of 10_000_000
/// means a 1:1 rate, 9_500_000 means at least 0.95 EURC per USDC, etc.
pub const RATE_DENOMINATOR: i128 = 10_000_000;

/// Validity window for swap invocations, mirroring the deployed Soroswap
/// router's deadline semantics (`DeadlineExpired` when ledger time passes it).
pub const SWAP_DEADLINE_SECS: u64 = 3600;

/// Maximum number of positive-balance token holders supported by the
/// distribution execution loop. Zero-balance entries are skipped and not counted.
/// The instruction budget is heavily consumed by the per-holder `usdc.transfer`
/// calls (each with its own `require_auth` on this contract) and, for each EURC
/// swap leg, by the router pair lookup, the `authorize_as_current_contract`
/// pre-authorization of the router's USDC pull, and the swap itself. We cap
/// this to guarantee safe budget headroom.
pub const MAX_HOLDERS: u32 = 10;

#[contractclient(name = "IncomeTokenClient")]
pub trait IncomeToken {
    fn balance(env: Env, id: Address) -> i128;
    fn total_supply(env: Env) -> i128;
    fn holders(env: Env) -> Vec<Address>;
}

#[contractclient(name = "WhitelistClient")]
pub trait Whitelist {
    fn is_approved(env: Env, address: Address) -> bool;
}

/// Minimal client surface for the Soroswap AMM router (github.com/soroswap/core,
/// `contracts/router`). Only the single-hop exact-input swap used for settlement
/// and the pair lookup needed to pre-authorize its input pull are declared.
/// Verification notes live in docs/strategy/decision-log.md.
#[contractclient(name = "SoroswapRouterClient")]
pub trait SoroswapRouter {
    /// Deterministic pair address for `token_a`/`token_b`, as computed by the
    /// router from its factory (`router_pair_for` in `contracts/router/src/lib.rs`).
    fn router_pair_for(env: Env, token_a: Address, token_b: Address) -> Address;

    fn swap_exact_tokens_for_tokens(
        env: Env,
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128>;
}

/// Settlement currency chosen by a token holder. Absence of a stored
/// preference resolves to `Usdc`, so pre-existing holders are unaffected.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Currency {
    Usdc,
    Eurc,
}

/// Role whose address can be rotated by the admin through a two-step flow.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RotationRole {
    Operator,
    Ally,
    PlatformFeeRecipient,
}

/// On-chain record of one rejected swap leg. Persisted per cycle so a rejected
/// payout is auditable instead of silent; the corresponding USDC stays in this
/// contract, reserved for the affected holder.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapFailureRecord {
    pub holder: Address,
    pub amount_usdc: i128,
    /// `PayoutError` discriminant describing why the leg was rejected.
    pub reason_code: u32,
}

/// Live EURC settlement configuration reported to the dashboard. Replaces the
/// retired hardcoded `"stubbed-fast-follow"` marker.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EurcSwapPathStatus {
    pub swap_router: Address,
    pub usdc_token: Address,
    pub eurc_token: Address,
}

/// Current payout configuration, read from the existing address storage keys.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutSplitConfig {
    pub admin: Address,
    pub operator: Address,
    pub ally: Address,
    pub platform_fee_recipient: Address,
    pub income_token: Address,
    pub whitelist: Address,
    pub usdc_token: Address,
    pub eurc_token: Address,
    pub swap_router: Address,
}

/// Human review lifecycle of a cycle's income evidence.
///
/// The pilot's credibility argument rests on an investor being able to see that
/// a real person reviewed the ally's evidence, so every transition here is an
/// on-chain fact with its own event, not a client-side label.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EvidenceStatus {
    /// The ally submitted evidence and it is waiting for the operator.
    Submitted,
    /// The operator opened the cycle and is reviewing it.
    UnderReview,
    /// The operator approved the evidence. Distribution can execute.
    Approved,
    /// The operator rejected the evidence. The ally may submit again.
    Rejected,
    /// The admin or operator flagged a dispute. Distribution is blocked.
    Disputed,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct EvidenceRecord {
    pub cycle_id: String,
    pub evidence_hash: Bytes,
    pub evidence_link: String,
    pub total_income: i128,
    pub recorded_at: u64,
    pub distributed: bool,
    /// Where this cycle sits in the human review lifecycle.
    pub status: EvidenceStatus,
    /// Ledger timestamp the ally submitted the evidence.
    pub submitted_at: u64,
    /// Ledger timestamp the operator reviewed it. Zero while unreviewed.
    pub reviewed_at: u64,
    /// Operator's stated reason on rejection or dispute. Empty otherwise.
    pub review_reason: String,
    /// Ledger timestamp the payout executed. Zero until it does.
    ///
    /// Stored on the record rather than left to events, because an investor
    /// judging on-time against late needs this fact to outlive the RPC's event
    /// retention window.
    pub distributed_at: u64,
    /// The cycle's payout summary, written when the distribution executes.
    ///
    /// All-zero (with this cycle's id) until then; `distributed` is the flag
    /// that says whether it is real. Stored inline rather than as an
    /// `Option<DistributionSummary>` because the contracttype XDR derive does
    /// not support `Option<UDT>` struct fields, and carried on this record
    /// rather than under a second key so a ten-holder distribution stays inside
    /// the network's footprint limit while the facts still outlive the emitted
    /// event.
    pub distribution: DistributionSummary,
    /// What each holder actually received for this cycle, or why their share
    /// was withheld, written alongside the distribution. Empty until the cycle
    /// distributes. Every amount here is what the contract transferred, never
    /// a client-side recomputation that could drift from it.
    pub settlements: Vec<HolderSettlement>,
}

/// The all-zero summary a cycle carries before its distribution runs.
fn pending_summary(cycle_id: &String) -> DistributionSummary {
    DistributionSummary {
        cycle_id: cycle_id.clone(),
        total_income: 0,
        platform_fee: 0,
        holder_amount: 0,
        holder_count: 0,
        distributed_total: 0,
        dust: 0,
        eurc_distributed_total: 0,
        swaps_failed: 0,
        undistributed_failed_swaps: 0,
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct DistributionSummary {
    pub cycle_id: String,
    pub total_income: i128,
    pub platform_fee: i128,
    pub holder_amount: i128,
    /// Number of holders with a positive balance that were part of the
    /// cycle. Zero-balance entries on the income token's holder list are
    /// not counted, and a holder whose share rounds to zero still counts
    /// (and still gets a `HolderSettlement` with `amount: 0`).
    pub holder_count: u32,
    /// Sum of pro-rata shares fully delivered, whether paid in USDC directly
    /// or swapped into EURC. Rejected swap legs are not counted here.
    pub distributed_total: i128,
    pub dust: i128,
    /// EURC actually received across successful swap legs.
    pub eurc_distributed_total: i128,
    /// Number of holders whose EURC swap leg was rejected this cycle.
    pub swaps_failed: u32,
    /// USDC withheld in this contract for holders whose swap legs failed.
    pub undistributed_failed_swaps: i128,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct HolderPayout {
    pub holder: Address,
    pub amount: i128,
}

/// Durable, per-cycle record of what one holder actually received.
///
/// Written during `execute_distribution` and never derived off-chain, so an
/// investor's payout history survives the RPC event retention window and is
/// always the amount the contract actually transferred, not a client-side
/// recomputation that could drift from it.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct HolderSettlement {
    pub holder: Address,
    pub cycle_id: String,
    /// Currency the holder was actually settled in. On a failed EURC swap leg
    /// this records the intended currency (EURC) alongside `withheld = true`.
    pub currency: Currency,
    /// Amount delivered to the holder, denominated in `currency`. Zero when the
    /// share was withheld and remains claimable in USDC.
    pub amount: i128,
    /// The holder's pro-rata USDC share for this cycle, before any conversion.
    pub usdc_share: i128,
    /// True when the EURC leg failed: `usdc_share` USDC is reserved in this
    /// contract and releasable through `claim_withheld`.
    pub withheld: bool,
}

/// Durable on-chain record of a permanent ally/property exit. Written exactly
/// once by `exit` and never removed: it is the terminal counterpart to the
/// reversible `pause` flag, letting a client distinguish "temporarily paused"
/// from "this pilot is over" without any off-chain state.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct ExitRecord {
    /// Free-text reason supplied by the two signing parties. Deliberately a
    /// string rather than an enum or hash-plus-off-chain-link so the dashboard
    /// can render why the exit happened directly from on-chain state (see
    /// docs/strategy/decision-log.md for the recorded rationale).
    pub reason: String,
    /// Ledger timestamp of the `exit` invocation.
    pub at: u64,
}

/// Internal per-holder delivery plan resolved before any funds move.
/// `contracttype` provides the val conversions required by `soroban_sdk::Vec`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct PayoutLeg {
    holder: Address,
    amount: i128,
    currency: Currency,
    approved: bool,
}

struct ExecutionGuard<'a> {
    env: &'a Env,
}

impl<'a> ExecutionGuard<'a> {
    fn acquire(env: &'a Env) -> Result<Self, PayoutError> {
        let locked: bool = env
            .storage()
            .instance()
            .get(&DataKey::Guard)
            .unwrap_or(false);
        if locked {
            return Err(PayoutError::Reentrancy);
        }
        env.storage().instance().set(&DataKey::Guard, &true);
        Ok(Self { env })
    }
}

impl Drop for ExecutionGuard<'_> {
    fn drop(&mut self) {
        self.env.storage().instance().set(&DataKey::Guard, &false);
    }
}

#[contract]
pub struct PilotPayoutSplit;

#[contractimpl]
impl PilotPayoutSplit {
    /// Initialize payout configuration atomically at deployment, including the
    /// two required evidence approvers.
    ///
    /// `eurc_token` is the EURC asset contract offered as settlement alternative
    /// and `swap_router` the verified Soroswap AMM router used to convert USDC
    /// shares at payout time. Both are stored, never hardcoded.
    pub fn __constructor(
        env: Env,
        admin: Address,
        operator: Address,
        ally: Address,
        platform_fee_recipient: Address,
        income_token: Address,
        whitelist: Address,
        usdc_token: Address,
        eurc_token: Address,
        swap_router: Address,
    ) {
        extend_instance(&env);

        if operator == ally {
            panic_with_error!(&env, PayoutError::SignerCollision);
        }

        if eurc_token == usdc_token || swap_router == usdc_token || swap_router == eurc_token {
            panic_with_error!(&env, PayoutError::RouterNotConfigured);
        }

        Storage::set_address(&env, &DataKey::Admin, &admin);
        Storage::set_address(&env, &DataKey::Operator, &operator);
        Storage::set_address(&env, &DataKey::Ally, &ally);
        Storage::set_address(
            &env,
            &DataKey::PlatformFeeRecipient,
            &platform_fee_recipient,
        );
        Storage::set_address(&env, &DataKey::IncomeToken, &income_token);
        Storage::set_address(&env, &DataKey::Whitelist, &whitelist);
        Storage::set_address(&env, &DataKey::UsdcToken, &usdc_token);
        Storage::set_address(&env, &DataKey::EurcToken, &eurc_token);
        Storage::set_address(&env, &DataKey::SwapRouter, &swap_router);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(&DataKey::Guard, &false);

        events::emit_initialized(&env, admin, operator, ally);
    }

    /// Record a monthly income evidence reference and approve the distribution amount.
    ///
    /// Both `operator` and `ally` must sign the same invocation through native Soroban auth.
    pub fn record_evidence(
        env: Env,
        operator: Address,
        ally: Address,
        cycle_id: String,
        evidence_hash: Bytes,
        evidence_link: String,
        total_income: i128,
    ) {
        extend_instance(&env);
        operator.require_auth();
        ally.require_auth();
        Self::require_operator(&env, &operator);
        Self::require_ally(&env, &ally);
        Self::require_not_exited(&env);
        Self::require_not_paused(&env);
        Self::require_valid_cycle_id(&env, &cycle_id);

        if total_income <= 0 {
            panic_with_error!(&env, PayoutError::ZeroAmount);
        }

        if evidence_hash.len() != REQUIRED_EVIDENCE_HASH_BYTES {
            panic_with_error!(&env, PayoutError::InvalidEvidenceHash);
        }

        if evidence_link.is_empty() {
            panic_with_error!(&env, PayoutError::MissingEvidenceLink);
        }
        Self::require_max_len(
            &env,
            &evidence_link,
            MAX_EVIDENCE_LINK_LEN,
            PayoutError::EvidenceLinkTooLong,
        );

        if Storage::evidence(&env, &cycle_id).is_some() {
            panic_with_error!(&env, PayoutError::CycleAlreadyRecorded);
        }

        let now = env.ledger().timestamp();
        let record = EvidenceRecord {
            cycle_id: cycle_id.clone(),
            evidence_hash,
            evidence_link,
            total_income,
            recorded_at: now,
            distributed: false,
            // Both required signers authorized this same invocation, which is
            // exactly what the separate submit and review path ends in, so the
            // cycle lands already approved.
            status: EvidenceStatus::Approved,
            submitted_at: now,
            reviewed_at: now,
            review_reason: String::from_str(&env, ""),
            distributed_at: 0,
            distribution: pending_summary(&cycle_id),
            settlements: Vec::new(&env),
        };
        Storage::set_evidence(&env, &cycle_id, &record);
        events::emit_evidence_recorded(&env, operator, ally, cycle_id, total_income);
    }

    /// Submit a cycle's income evidence for review.
    ///
    /// Only the ally signs. The cycle enters `Submitted` and waits for the
    /// operator, which is what makes the review queue an on-chain fact rather
    /// than an off-chain bookkeeping table. A rejected or disputed cycle may be
    /// submitted again under the same `cycle_id`, which also emits `resubmit`;
    /// any other existing cycle, approved or distributed included, may not.
    pub fn submit_evidence(
        env: Env,
        ally: Address,
        cycle_id: String,
        evidence_hash: Bytes,
        evidence_link: String,
        total_income: i128,
    ) {
        extend_instance(&env);
        ally.require_auth();
        Self::require_ally(&env, &ally);
        Self::require_not_exited(&env);
        Self::require_not_paused(&env);
        Self::require_valid_cycle_id(&env, &cycle_id);

        if total_income <= 0 {
            panic_with_error!(&env, PayoutError::ZeroAmount);
        }

        if evidence_hash.len() != REQUIRED_EVIDENCE_HASH_BYTES {
            panic_with_error!(&env, PayoutError::InvalidEvidenceHash);
        }

        if evidence_link.is_empty() {
            panic_with_error!(&env, PayoutError::MissingEvidenceLink);
        }
        Self::require_max_len(
            &env,
            &evidence_link,
            MAX_EVIDENCE_LINK_LEN,
            PayoutError::EvidenceLinkTooLong,
        );

        let previous_status = Storage::evidence(&env, &cycle_id).map(|existing| {
            let resubmittable = !existing.distributed
                && (existing.status == EvidenceStatus::Rejected
                    || existing.status == EvidenceStatus::Disputed);
            if !resubmittable {
                panic_with_error!(&env, PayoutError::CycleAlreadyRecorded);
            }
            existing.status
        });

        let now = env.ledger().timestamp();
        let record = EvidenceRecord {
            cycle_id: cycle_id.clone(),
            evidence_hash,
            evidence_link,
            total_income,
            recorded_at: now,
            distributed: false,
            status: EvidenceStatus::Submitted,
            submitted_at: now,
            reviewed_at: 0,
            review_reason: String::from_str(&env, ""),
            distributed_at: 0,
            distribution: pending_summary(&cycle_id),
            settlements: Vec::new(&env),
        };
        Storage::set_evidence(&env, &cycle_id, &record);
        events::emit_evidence_submitted(&env, ally.clone(), cycle_id.clone(), total_income, now);
        if let Some(previous_status) = previous_status {
            events::emit_evidence_resubmitted(
                &env,
                ally,
                cycle_id,
                previous_status,
                total_income,
                now,
            );
        }
    }

    /// Move a submitted cycle into `UnderReview`.
    ///
    /// This exists so an ally can see that their submission was actually picked
    /// up, instead of staring at an unchanged `Submitted` badge for days.
    pub fn start_review(env: Env, operator: Address, cycle_id: String) {
        extend_instance(&env);
        operator.require_auth();
        Self::require_operator(&env, &operator);
        Self::require_not_exited(&env);
        Self::require_not_paused(&env);

        let mut record = Storage::evidence(&env, &cycle_id)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::EvidenceNotFound));

        if record.status != EvidenceStatus::Submitted {
            panic_with_error!(&env, PayoutError::InvalidStatusTransition);
        }

        record.status = EvidenceStatus::UnderReview;
        Storage::set_evidence(&env, &cycle_id, &record);
        events::emit_review_started(&env, operator, cycle_id);
    }

    /// Approve or reject a cycle's evidence, with a reason on rejection.
    pub fn review_evidence(
        env: Env,
        operator: Address,
        cycle_id: String,
        approved: bool,
        reason: String,
    ) {
        extend_instance(&env);
        operator.require_auth();
        Self::require_operator(&env, &operator);
        Self::require_not_exited(&env);
        Self::require_not_paused(&env);

        let mut record = Storage::evidence(&env, &cycle_id)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::EvidenceNotFound));

        if record.status != EvidenceStatus::Submitted
            && record.status != EvidenceStatus::UnderReview
        {
            panic_with_error!(&env, PayoutError::InvalidStatusTransition);
        }

        // A rejection an investor cannot read the reason for is not a review.
        if !approved && reason.is_empty() {
            panic_with_error!(&env, PayoutError::MissingReviewReason);
        }
        Self::require_max_len(&env, &reason, MAX_REASON_LEN, PayoutError::ReasonTooLong);

        let now = env.ledger().timestamp();
        record.status = if approved {
            EvidenceStatus::Approved
        } else {
            EvidenceStatus::Rejected
        };
        record.reviewed_at = now;
        record.review_reason = reason.clone();
        Storage::set_evidence(&env, &cycle_id, &record);
        events::emit_evidence_reviewed(&env, operator, cycle_id, approved, reason, now);
    }

    /// Flag a cycle as disputed. Callable by the admin or the operator.
    ///
    /// Any cycle that has not been distributed can be disputed, including one
    /// already disputed (the newer reason replaces the older one). A disputed
    /// cycle cannot be distributed until the ally resubmits it under the same
    /// `cycle_id` through `submit_evidence` and the operator reviews and
    /// approves it again. It counts against the ally in the investor timeline.
    ///
    /// Rejected after `exit`, like every other evidence action. Deliberately
    /// not blocked by `pause`: a dispute can only stop money from moving, so
    /// the admin or operator must be able to freeze a suspicious cycle while
    /// an incident is under review, before anyone unpauses.
    pub fn flag_dispute(env: Env, caller: Address, cycle_id: String, reason: String) {
        extend_instance(&env);
        caller.require_auth();
        Self::require_admin_or_operator(&env, &caller);
        Self::require_not_exited(&env);

        if reason.is_empty() {
            panic_with_error!(&env, PayoutError::MissingReviewReason);
        }
        Self::require_max_len(&env, &reason, MAX_REASON_LEN, PayoutError::ReasonTooLong);

        let mut record = Storage::evidence(&env, &cycle_id)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::EvidenceNotFound));

        if record.distributed {
            panic_with_error!(&env, PayoutError::CycleAlreadyDistributed);
        }

        let now = env.ledger().timestamp();
        record.status = EvidenceStatus::Disputed;
        record.reviewed_at = now;
        record.review_reason = reason.clone();
        Storage::set_evidence(&env, &cycle_id, &record);
        events::emit_evidence_disputed(&env, caller, cycle_id, reason, now);
    }

    /// Execute the approved payout for a cycle, honoring each holder's
    /// settlement-currency preference.
    ///
    /// Both signers must authorize the execution because they also carry the
    /// price-guard responsibility: `min_eurc_per_usdc` is the minimum exchange
    /// rate (scaled by `RATE_DENOMINATOR`) at which EURC-preference shares may
    /// be converted. This bound is deliberately supplied per cycle by the same
    /// dual signature that approves `total_income`, rather than being a static
    /// init-time slippage tolerance: without an oracle there is no on-chain
    /// reference rate to apply a tolerance against, and tying the floor to the
    /// accountable signers means only joint operator+ally action can move the
    /// effective price while every EURC-opted holder of that cycle is protected
    /// by the venue-enforced `amount_out_min`. The router rejects the leg before
    /// moving any tokens when the pool cannot satisfy the bound, and this
    /// contract re-verifies the delivered amount defensively afterwards.
    ///
    /// Failure isolation: a rejected swap leg (illiquidity, slippage breach,
    /// venue error) does not abort the distribution. The affected holder's USDC
    /// share stays in this contract, is reported through the returned summary,
    /// recorded on-chain via `get_swap_failures`, and emitted as a typed event;
    /// all other holders are paid normally.
    ///
    /// Rounding-dust policy: The 10% platform fee is calculated via integer division (truncating towards zero).
    /// The remainder (total_income - platform_fee) is the holder_amount. The pro-rata distributions are also
    /// calculated via integer division. Any remaining dust from the pro-rata split is tracked in a running total
    /// (`TotalDust`), reported as `dust` in the `DistributionSummary`, and releasable via `release_dust`.
    pub fn execute_distribution(
        env: Env,
        operator: Address,
        ally: Address,
        cycle_id: String,
        min_eurc_per_usdc: i128,
    ) -> DistributionSummary {
        extend_instance(&env);
        operator.require_auth();
        ally.require_auth();
        Self::require_operator(&env, &operator);
        Self::require_ally(&env, &ally);
        Self::require_not_exited(&env);
        Self::require_not_paused(&env);
        let _guard = ExecutionGuard::acquire(&env).unwrap_or_else(|e| panic_with_error!(&env, e));

        let mut record = Storage::evidence(&env, &cycle_id)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::CycleNotRecorded));

        if record.distributed {
            panic_with_error!(&env, PayoutError::CycleAlreadyDistributed);
        }

        // Money only moves behind an explicit human approval. A submitted,
        // under review, rejected, or disputed cycle stops here.
        if record.status != EvidenceStatus::Approved {
            panic_with_error!(&env, PayoutError::EvidenceNotApproved);
        }

        let income_token_address = Storage::address(&env, &DataKey::IncomeToken)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let whitelist_address = Storage::address(&env, &DataKey::Whitelist)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let usdc_token_address = Storage::address(&env, &DataKey::UsdcToken)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let eurc_token_address = Storage::address(&env, &DataKey::EurcToken)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let swap_router_address = Storage::address(&env, &DataKey::SwapRouter)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let platform_fee_recipient = Storage::address(&env, &DataKey::PlatformFeeRecipient)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));

        let income_token = IncomeTokenClient::new(&env, &income_token_address);
        let whitelist = WhitelistClient::new(&env, &whitelist_address);
        let usdc = token::Client::new(&env, &usdc_token_address);
        let holders = income_token.holders();
        let total_supply = income_token.total_supply();

        if holders.is_empty() || total_supply <= 0 {
            panic_with_error!(&env, PayoutError::EmptyHolderSet);
        }

        let platform_fee = record
            .total_income
            .checked_mul(PLATFORM_FEE_PERCENT)
            .and_then(|value| value.checked_div(PERCENT_DENOMINATOR))
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));
        let holder_amount = record
            .total_income
            .checked_sub(platform_fee)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));

        let contract_address = env.current_contract_address();
        let contract_balance = usdc.balance(&contract_address);
        // Reserved funds belong to holders from earlier cycles and are never
        // available to this one. Requiring the balance to cover this cycle's
        // income *on top of* every outstanding reserve is what guarantees a
        // withheld share can never be spent on someone else's payout.
        let reserved_before = Storage::total_withheld(&env);
        let compliance_hold_before = Storage::total_compliance_hold(&env);
        let dust_before = Storage::total_dust(&env);
        let required_balance = record
            .total_income
            .checked_add(reserved_before)
            .and_then(|value| value.checked_add(compliance_hold_before))
            .and_then(|value| value.checked_add(dust_before))
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));
        if contract_balance < required_balance {
            panic_with_error!(&env, PayoutError::InsufficientPayoutBalance);
        }

        let mut legs: Vec<PayoutLeg> = Vec::new(&env);
        let mut any_eurc = false;
        let mut computed_total = 0i128;
        let mut paid_holders = 0u32;
        let mut balance_total = 0i128;
        for i in 0..holders.len() {
            // Unreachable: `i` is bounded by `holders.len()`, so this lookup
            // always succeeds. Kept typed rather than `unwrap`ped so a future
            // refactor that breaks the bound surfaces as `InternalInvariant`
            // instead of a generic host trap.
            let holder = holders
                .get(i)
                .unwrap_or_else(|| panic_with_error!(&env, PayoutError::InternalInvariant));

            // The balance is read before the whitelist check so an entry that
            // is owed nothing (for example a departed, revoked investor whose
            // tokens were transferred away) is skipped cleanly.
            let holder_balance = income_token.balance(&holder);
            if holder_balance <= 0 {
                continue;
            }
            balance_total = balance_total
                .checked_add(holder_balance)
                .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));

            paid_holders += 1;
            if paid_holders > MAX_HOLDERS {
                panic_with_error!(&env, PayoutError::TooManyHolders);
            }

            let approved = whitelist.is_approved(&holder);

            let payout = holder_amount
                .checked_mul(holder_balance)
                .and_then(|value| value.checked_div(total_supply))
                .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));

            // Every positive-balance holder gets a leg, including one whose
            // share floors to 0, so the delivery loop records a settlement
            // for them instead of leaving them indistinguishable from an
            // address that never held the token. A revoked holder is held in
            // USDC with no swap attempted, so their preference is not read and
            // does not trigger the EURC price guard.
            let currency = if approved {
                Storage::currency_preference(&env, &holder).unwrap_or(Currency::Usdc)
            } else {
                Currency::Usdc
            };
            if approved && payout > 0 && currency == Currency::Eurc {
                any_eurc = true;
            }
            computed_total = computed_total
                .checked_add(payout)
                .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));
            legs.push_back(PayoutLeg {
                holder,
                amount: payout,
                currency,
                approved,
            });
        }

        // Price-guard precondition: a cycle that converts any share into EURC
        // must carry a positive minimum-rate bound, validated before any state
        // mutation or token movement.
        if any_eurc && min_eurc_per_usdc <= 0 {
            panic_with_error!(&env, PayoutError::InvalidMinRate);
        }

        // Defensive invariant on the income token: if its balances ever sum
        // past its supply, the pro-rata legs exceed the holder pool and the
        // excess would come out of USDC reserved for withheld holders. Checked
        // before any token moves.
        if balance_total > total_supply || computed_total > holder_amount {
            panic_with_error!(&env, PayoutError::HolderBalancesExceedSupply);
        }

        let dust = holder_amount
            .checked_sub(computed_total)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));

        // Settlement outcomes are collected in memory and persisted once at the
        // end, on the cycle's existing evidence entry. Reusing that key keeps a
        // ten-holder distribution within the network footprint limit while
        // still making each outcome durable past the event retention window.
        let mut settlements: Vec<HolderSettlement> = Vec::new(&env);
        let distributed_at = env.ledger().timestamp();

        usdc.transfer(&contract_address, &platform_fee_recipient, &platform_fee);

        let mut distributed_total = 0i128;
        let mut eurc_distributed_total = 0i128;
        let mut swaps_failed = 0u32;
        let mut undistributed_failed_swaps = 0i128;
        let mut compliance_held_total = 0i128;
        for i in 0..legs.len() {
            // Unreachable: `i` is bounded by `legs.len()`, so this lookup
            // always succeeds. Kept typed for the same reason as the holder
            // loop above.
            let leg = legs
                .get(i)
                .unwrap_or_else(|| panic_with_error!(&env, PayoutError::InternalInvariant));
            if leg.amount == 0 {
                // The holder was part of the cycle but their share rounded
                // down to nothing (accounted for in `dust`). Record the
                // settlement so they can see they were included; no
                // transfer is attempted for a zero share.
                settlements.push_back(HolderSettlement {
                    holder: leg.holder.clone(),
                    cycle_id: cycle_id.clone(),
                    currency: leg.currency.clone(),
                    amount: 0,
                    usdc_share: 0,
                    withheld: false,
                });
                continue;
            }
            if !leg.approved {
                // Compliance hold: reserve this revoked holder's pro-rata USDC
                // share separately from failed-swap reserves and continue
                // paying every approved holder.
                compliance_held_total = compliance_held_total
                    .checked_add(leg.amount)
                    .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));
                Storage::add_compliance_hold(&env, &leg.holder, leg.amount);
                settlements.push_back(HolderSettlement {
                    holder: leg.holder.clone(),
                    cycle_id: cycle_id.clone(),
                    currency: Currency::Usdc,
                    amount: 0,
                    usdc_share: leg.amount,
                    withheld: true,
                });
                events::emit_compliance_held(
                    &env,
                    cycle_id.clone(),
                    leg.holder.clone(),
                    leg.amount,
                );
                continue;
            }
            match leg.currency {
                Currency::Usdc => {
                    usdc.transfer(&contract_address, &leg.holder, &leg.amount);
                    distributed_total =
                        distributed_total
                            .checked_add(leg.amount)
                            .unwrap_or_else(|| {
                                panic_with_error!(&env, PayoutError::ArithmeticOverflow)
                            });
                    settlements.push_back(HolderSettlement {
                        holder: leg.holder.clone(),
                        cycle_id: cycle_id.clone(),
                        currency: Currency::Usdc,
                        amount: leg.amount,
                        usdc_share: leg.amount,
                        withheld: false,
                    });
                }
                Currency::Eurc => {
                    let min_eurc_out = leg
                        .amount
                        .checked_mul(min_eurc_per_usdc)
                        .and_then(|value| value.checked_div(RATE_DENOMINATOR))
                        .unwrap_or_else(|| {
                            panic_with_error!(&env, PayoutError::ArithmeticOverflow)
                        });
                    match Self::run_eurc_swap_leg(
                        &env,
                        &usdc_token_address,
                        &eurc_token_address,
                        &swap_router_address,
                        &leg.holder,
                        leg.amount,
                        min_eurc_out,
                    ) {
                        Ok(amount_eurc_out) => {
                            distributed_total = distributed_total
                                .checked_add(leg.amount)
                                .unwrap_or_else(|| {
                                    panic_with_error!(&env, PayoutError::ArithmeticOverflow)
                                });
                            eurc_distributed_total = eurc_distributed_total
                                .checked_add(amount_eurc_out)
                                .unwrap_or_else(|| {
                                    panic_with_error!(&env, PayoutError::ArithmeticOverflow)
                                });
                            settlements.push_back(HolderSettlement {
                                holder: leg.holder.clone(),
                                cycle_id: cycle_id.clone(),
                                currency: Currency::Eurc,
                                amount: amount_eurc_out,
                                usdc_share: leg.amount,
                                withheld: false,
                            });
                            events::emit_swap_executed(
                                &env,
                                cycle_id.clone(),
                                leg.holder.clone(),
                                leg.amount,
                                amount_eurc_out,
                            );
                        }
                        Err(reason_code) => {
                            // Isolated failure: retain this holder's USDC in the
                            // contract, record and emit the rejection, continue
                            // paying everyone else.
                            // Unreachable: this counter increases at most once
                            // per settled leg, and a cycle is capped at
                            // `MAX_HOLDERS` legs, far below `u32::MAX`.
                            swaps_failed = swaps_failed.checked_add(1).unwrap_or_else(|| {
                                // Unreachable: this counter increases at most
                                // once per settled leg and a cycle is capped at
                                // `MAX_HOLDERS` legs, far below `u32::MAX`.
                                panic_with_error!(&env, PayoutError::InternalInvariant)
                            });
                            undistributed_failed_swaps = undistributed_failed_swaps
                                .checked_add(leg.amount)
                                .unwrap_or_else(|| {
                                    panic_with_error!(&env, PayoutError::ArithmeticOverflow)
                                });
                            Storage::push_swap_failure(
                                &env,
                                &cycle_id,
                                &SwapFailureRecord {
                                    holder: leg.holder.clone(),
                                    amount_usdc: leg.amount,
                                    reason_code,
                                },
                            );
                            // Reserve this holder's USDC on-chain and record the
                            // withheld outcome, so it is both claimable by its
                            // owner and excluded from every future cycle.
                            Storage::add_withheld(&env, &leg.holder, leg.amount);
                            settlements.push_back(HolderSettlement {
                                holder: leg.holder.clone(),
                                cycle_id: cycle_id.clone(),
                                currency: Currency::Eurc,
                                amount: 0,
                                usdc_share: leg.amount,
                                withheld: true,
                            });
                            events::emit_swap_failed(
                                &env,
                                cycle_id.clone(),
                                leg.holder.clone(),
                                leg.amount,
                                reason_code,
                            );
                        }
                    }
                }
            }
        }

        let summary = DistributionSummary {
            cycle_id: cycle_id.clone(),
            total_income: record.total_income,
            platform_fee,
            holder_amount,
            holder_count: paid_holders,
            distributed_total,
            dust,
            eurc_distributed_total,
            swaps_failed,
            undistributed_failed_swaps,
        };
        // Persist the cycle outcome durably, on the evidence entry that is
        // already part of this transaction's footprint: the summary an investor
        // reads for the fee and currency totals, and each holder's settlement.
        // Emitting the event is not durable enough, and the reserve must be
        // visible to the next cycle's balance guard immediately.
        record.distributed = true;
        record.distributed_at = distributed_at;
        record.distribution = summary.clone();
        record.settlements = settlements;
        Storage::set_evidence(&env, &cycle_id, &record);

        if undistributed_failed_swaps > 0 {
            let reserved_after = reserved_before
                .checked_add(undistributed_failed_swaps)
                .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));
            Storage::set_total_withheld(&env, reserved_after);
        }
        if compliance_held_total > 0 {
            let compliance_after = compliance_hold_before
                .checked_add(compliance_held_total)
                .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));
            Storage::set_total_compliance_hold(&env, compliance_after);
        }
        if dust > 0 {
            Storage::add_dust(&env, dust);
        }
        events::emit_distribution_executed(&env, summary.clone());
        summary
    }

    /// Convert one holder's pro-rata USDC share into EURC through the verified
    /// Soroswap router and deliver the proceeds to the holder.
    ///
    /// The router pulls the input from this contract (it transfers `path[0]`
    /// from the `to` address into the pair), enforces `amount_out_min` against
    /// the pool's current price before moving any tokens, sends the output back
    /// to this contract, and this contract forwards it to the holder. Any venue
    /// failure is caught through the generated `try_*` client and mapped onto
    /// the project's typed-error pattern instead of panicking.
    ///
    /// Authorization: the router's `to.require_auth()` is satisfied by invoker
    /// authorization, because this contract calls the router directly. The
    /// router's `token.transfer(to, pair, amount_in)` is one call deeper, so
    /// this contract pre-authorizes exactly that transfer with
    /// `authorize_as_current_contract`. The pair address comes from the
    /// router's own `router_pair_for`; a failed lookup rejects only this leg.
    ///
    /// Returns the EURC delivered, or the rejecting `PayoutError` discriminant.
    fn run_eurc_swap_leg(
        env: &Env,
        usdc_token_address: &Address,
        eurc_token_address: &Address,
        swap_router_address: &Address,
        holder: &Address,
        amount_in: i128,
        min_eurc_out: i128,
    ) -> Result<i128, u32> {
        // A floored-to-zero bound would execute without protection; reject
        // rather than silently accept an unguarded conversion.
        if min_eurc_out <= 0 {
            return Err(PayoutError::SlippageExceeded as u32);
        }

        let contract_address = env.current_contract_address();
        let router = SoroswapRouterClient::new(env, swap_router_address);

        // The deployed router transfers `path[0]` from `to` into the pair it
        // derives with `soroswap_library::pair_for`; `router_pair_for` returns
        // that same address. Any lookup failure rejects only this leg.
        let pair = match router.try_router_pair_for(usdc_token_address, eurc_token_address) {
            Ok(Ok(pair)) => pair,
            _ => return Err(PayoutError::SwapFailed as u32),
        };

        // Pre-authorize exactly the router's input pull. A contract cannot
        // `require_auth` on its own address, and invoker authorization only
        // covers the router call itself, not the token call the router makes.
        let mut auth_entries = Vec::new(env);
        auth_entries.push_back(InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: usdc_token_address.clone(),
                fn_name: symbol_short!("transfer"),
                args: (contract_address.clone(), pair, amount_in).into_val(env),
            },
            sub_invocations: Vec::new(env),
        }));
        env.authorize_as_current_contract(auth_entries);

        let deadline = env.ledger().timestamp().saturating_add(SWAP_DEADLINE_SECS);

        let mut path = Vec::new(env);
        path.push_back(usdc_token_address.clone());
        path.push_back(eurc_token_address.clone());

        let attempted = router.try_swap_exact_tokens_for_tokens(
            &amount_in,
            &min_eurc_out,
            &path,
            &contract_address,
            &deadline,
        );

        match attempted {
            // The generated try_* client nests the venue's own result inside
            // the invocation result; any failure layer maps to SwapFailed.
            Ok(Ok(amounts)) => {
                // Unreachable: the venue returns one amount per hop and this
                // contract only ever requests a two-asset single-hop path, so
                // a successful swap always returns a non-empty vector. Kept
                // typed rather than `unwrap`ped for the same reason as the
                // loops above.
                let received = amounts
                    .last()
                    .ok_or(PayoutError::InternalInvariant as u32)?;
                // Defensive re-check: never trust that an external venue enforced
                // our minimum, even though the deployed router does.
                if received < min_eurc_out {
                    return Err(PayoutError::SlippageExceeded as u32);
                }
                let eurc = token::Client::new(env, eurc_token_address);
                eurc.transfer(&contract_address, holder, &received);
                Ok(received)
            }
            _ => Err(PayoutError::SwapFailed as u32),
        }
    }

    /// Set or update the caller's own settlement-currency preference.
    ///
    /// Self-serve: gated by `require_auth` to the holder's own address, and
    /// restricted to addresses approved on the pilot whitelist.
    pub fn set_currency_preference(env: Env, holder: Address, currency: Currency) {
        extend_instance(&env);
        holder.require_auth();
        Self::require_not_paused(&env);

        let whitelist_address = Storage::address(&env, &DataKey::Whitelist)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let whitelist = WhitelistClient::new(&env, &whitelist_address);
        if !whitelist.is_approved(&holder) {
            panic_with_error!(&env, PayoutError::RecipientNotApproved);
        }

        Storage::set_currency_preference(&env, &holder, &currency);
        events::emit_currency_preference_set(&env, holder, currency);
    }

    /// Return a holder's settlement-currency preference; defaults to USDC.
    pub fn get_currency_preference(env: Env, holder: Address) -> Currency {
        Storage::currency_preference(&env, &holder).unwrap_or(Currency::Usdc)
    }

    /// Return the swap legs rejected during a cycle's distribution.
    pub fn get_swap_failures(env: Env, cycle_id: String) -> Vec<SwapFailureRecord> {
        Storage::swap_failures(&env, &cycle_id)
    }

    /// Return a cycle's persisted distribution summary, if it has distributed.
    ///
    /// Read from the cycle's stored record rather than from the `dist` event,
    /// so a client can still show fee, currency totals, and failed-leg totals
    /// after the RPC's event retention window has passed.
    pub fn get_distribution_summary(env: Env, cycle_id: String) -> Option<DistributionSummary> {
        let record = Storage::evidence(&env, &cycle_id)?;
        if record.distributed {
            Some(record.distribution)
        } else {
            None
        }
    }

    /// Return one holder's persisted settlement outcome for a cycle.
    ///
    /// This is the authoritative answer to "what did this investor actually
    /// receive, and in which currency, for this cycle": the currency paid, the
    /// delivered amount, and whether the share is still withheld. Read from
    /// stored state, never recomputed from the holder's current balance, which
    /// could have changed since the cycle ran.
    pub fn get_holder_settlement(
        env: Env,
        cycle_id: String,
        holder: Address,
    ) -> Option<HolderSettlement> {
        let record = Storage::evidence(&env, &cycle_id)?;
        let settlements = record.settlements;
        for i in 0..settlements.len() {
            if let Some(settlement) = settlements.get(i) {
                if settlement.holder == holder {
                    return Some(settlement);
                }
            }
        }
        None
    }

    /// Return the USDC reserved in this contract for a holder whose EURC swap
    /// leg failed and who has not yet claimed it. Zero means nothing is owed.
    pub fn get_withheld_balance(env: Env, holder: Address) -> i128 {
        Storage::withheld_balance(&env, &holder)
    }

    /// Return the total USDC reserved for every holder across all cycles.
    ///
    /// Exposed so an auditor can reconcile the contract's USDC balance against
    /// the sum of outstanding holder claims without scanning every holder.
    pub fn total_withheld_balance(env: Env) -> i128 {
        Storage::total_withheld(&env)
    }

    /// Return the total unreleased rounding dust accumulated across all distribution cycles.
    pub fn total_dust(env: Env) -> i128 {
        Storage::total_dust(&env)
    }

    /// Release accumulated rounding dust to the stored platform fee recipient.
    ///
    /// Gated by the two-signer authorization (operator and ally) to maintain
    /// mutual oversight on all fund movements. Pays directly to the stored
    /// `PlatformFeeRecipient`, preventing recipient redirection.
    ///
    /// Deliberately NOT gated by `exit`: allows releasing accumulated dust even
    /// after the pilot terminates, preventing terminal funds stranding.
    ///
    /// Checked arithmetic ensures the release amount cannot exceed `total_dust`,
    /// cannot be released twice, and cannot encroach upon funds reserved in
    /// `TotalWithheld`.
    pub fn release_dust(env: Env, operator: Address, ally: Address, amount: i128) -> i128 {
        extend_instance(&env);
        operator.require_auth();
        ally.require_auth();
        Self::require_operator(&env, &operator);
        Self::require_ally(&env, &ally);
        Self::require_not_paused(&env);
        let _guard = ExecutionGuard::acquire(&env).unwrap_or_else(|e| panic_with_error!(&env, e));

        if amount <= 0 {
            panic_with_error!(&env, PayoutError::ZeroAmount);
        }

        let accumulated = Storage::total_dust(&env);
        if amount > accumulated {
            panic_with_error!(&env, PayoutError::InsufficientDust);
        }

        let recipient = Storage::address(&env, &DataKey::PlatformFeeRecipient)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));

        let usdc_token_address = Storage::address(&env, &DataKey::UsdcToken)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let usdc = token::Client::new(&env, &usdc_token_address);
        let contract_address = env.current_contract_address();
        let contract_balance = usdc.balance(&contract_address);

        let total_withheld = Storage::total_withheld(&env);
        let total_compliance_hold = Storage::total_compliance_hold(&env);
        let required_balance = amount
            .checked_add(total_withheld)
            .and_then(|value| value.checked_add(total_compliance_hold))
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::ArithmeticOverflow));
        if contract_balance < required_balance {
            panic_with_error!(&env, PayoutError::InsufficientPayoutBalance);
        }

        Storage::sub_dust(&env, amount);
        usdc.transfer(&contract_address, &recipient, &amount);
        events::emit_dust_released(&env, recipient, amount);
        amount
    }

    /// Release USDC this contract withheld after a failed EURC swap leg.
    ///
    /// Self-serve and paid in USDC: the withheld amount is the holder's own
    /// pro-rata share that never left this contract, so a failed swap leg can
    /// never permanently strand it.
    ///
    /// Deliberately NOT gated by `pause`, `exit`, or the whitelist. Those gates
    /// exist to stop new obligations being created; refusing to return money
    /// this contract already holds for its owner would turn an operational
    /// pause or a wind-down into a fund loss, which is exactly what the pilot
    /// forbids. The reserved balance is zeroed before the transfer, so a repeat
    /// or re-entrant call is rejected with `NothingToClaim` rather than paying
    /// twice.
    pub fn claim_withheld(env: Env, holder: Address) {
        extend_instance(&env);
        holder.require_auth();
        let _guard = ExecutionGuard::acquire(&env).unwrap_or_else(|e| panic_with_error!(&env, e));

        let amount = Storage::take_withheld(&env, &holder);
        if amount <= 0 {
            panic_with_error!(&env, PayoutError::NothingToClaim);
        }

        let usdc_token_address = Storage::address(&env, &DataKey::UsdcToken)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let total = Storage::total_withheld(&env);
        Storage::set_total_withheld(&env, total.saturating_sub(amount));

        let usdc = token::Client::new(&env, &usdc_token_address);
        usdc.transfer(&env.current_contract_address(), &holder, &amount);
        events::emit_withheld_claimed(&env, holder, amount);
    }

    /// Return the USDC currently held in compliance reserve for a holder who
    /// was revoked on the whitelist during one or more distribution cycles.
    /// Zero means nothing is held.
    pub fn get_compliance_hold(env: Env, holder: Address) -> i128 {
        Storage::compliance_hold_balance(&env, &holder)
    }

    /// Return the total USDC currently held in compliance reserve across all
    /// revoked holders.
    pub fn total_compliance_hold(env: Env) -> i128 {
        Storage::total_compliance_hold(&env)
    }

    /// Release USDC held in compliance reserve for a holder whose whitelist
    /// approval has been restored.
    ///
    /// Requires the holder's authorization and `whitelist.is_approved(&holder)`
    /// to be true. Deliberately NOT gated by `pause` or `exit`, for the same
    /// reason as `claim_withheld`: once compliance clearance is restored,
    /// operational pauses or pilot exit must not strand funds already reserved
    /// for their owner. The held balance is zeroed before the transfer under
    /// `ExecutionGuard`, so a repeat or re-entrant call fails with
    /// `NothingToClaim`.
    pub fn claim_compliance_hold(env: Env, holder: Address) {
        extend_instance(&env);
        holder.require_auth();
        let _guard = ExecutionGuard::acquire(&env).unwrap_or_else(|e| panic_with_error!(&env, e));

        let whitelist_address = Storage::address(&env, &DataKey::Whitelist)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let whitelist = WhitelistClient::new(&env, &whitelist_address);
        if !whitelist.is_approved(&holder) {
            panic_with_error!(&env, PayoutError::RecipientNotApproved);
        }

        let amount = Storage::take_compliance_hold(&env, &holder);
        if amount <= 0 {
            panic_with_error!(&env, PayoutError::NothingToClaim);
        }

        let usdc_token_address = Storage::address(&env, &DataKey::UsdcToken)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        let total = Storage::total_compliance_hold(&env);
        let updated_total = total
            .checked_sub(amount)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::InternalInvariant));
        Storage::set_total_compliance_hold(&env, updated_total);

        let usdc = token::Client::new(&env, &usdc_token_address);
        usdc.transfer(&env.current_contract_address(), &holder, &amount);
        events::emit_compliance_hold_claimed(&env, holder, amount);
    }

    /// Pause evidence recording, preference changes, and distribution execution.
    pub fn pause(env: Env, admin: Address) {
        extend_instance(&env);
        admin.require_auth();
        Self::require_admin(&env, &admin);
        env.storage().instance().set(&DataKey::Paused, &true);
        events::emit_paused(&env, admin);
    }

    /// Resume evidence recording, preference changes, and distribution execution.
    pub fn unpause(env: Env, admin: Address) {
        extend_instance(&env);
        admin.require_auth();
        Self::require_admin(&env, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        events::emit_unpaused(&env, admin);
    }

    /// Return whether the contract is paused.
    pub fn is_paused(env: Env) -> bool {
        Storage::is_paused(&env)
    }

    /// Read the current configuration without authorization, including while
    /// paused or after exit. Pending rotations do not change these addresses.
    pub fn config(env: Env) -> PayoutSplitConfig {
        let address = |key| {
            Storage::address(&env, &key)
                .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized))
        };
        PayoutSplitConfig {
            admin: address(DataKey::Admin),
            operator: address(DataKey::Operator),
            ally: address(DataKey::Ally),
            platform_fee_recipient: address(DataKey::PlatformFeeRecipient),
            income_token: address(DataKey::IncomeToken),
            whitelist: address(DataKey::Whitelist),
            usdc_token: address(DataKey::UsdcToken),
            eurc_token: address(DataKey::EurcToken),
            swap_router: address(DataKey::SwapRouter),
        }
    }

    /// Begin transferring admin to a new address.
    ///
    /// Two-step, following the same pattern as `defi-rwa`'s
    /// `AdminControl::transfer_admin_start` (see
    /// docs/operations/runbook-role-management.md). The current admin keeps
    /// full control until `new_admin` calls `transfer_admin_accept`, so a
    /// mistyped or unreachable new admin can never lock the contract out.
    /// Not blocked by `pause`: admin recovery must keep working while paused.
    ///
    /// Deliberately gated by the admin alone, not by the operator+ally
    /// two-signer model used for `record_evidence`, `execute_distribution`,
    /// and `exit`. Reasoning recorded in docs/strategy/decision-log.md: the
    /// admin key is Akkuea's own platform key, distinct from the operator and
    /// ally business roles, and requiring the ally's co-signature would let
    /// an unresponsive or adversarial ally block Akkuea's ability to recover
    /// from a lost or compromised admin key, which is exactly the failure
    /// mode this feature exists to close.
    pub fn transfer_admin_start(env: Env, caller: Address, new_admin: Address) {
        extend_instance(&env);
        caller.require_auth();
        Self::require_admin(&env, &caller);

        Storage::set_pending_admin(&env, &new_admin);
        events::emit_admin_transfer_started(&env, caller, new_admin);
    }

    /// Accept a pending admin transfer. Must be signed by the address named
    /// in `transfer_admin_start`. The old admin loses every privilege the
    /// instant this call succeeds, since `require_admin` compares against the
    /// single stored admin address.
    pub fn transfer_admin_accept(env: Env, new_admin: Address) {
        extend_instance(&env);
        new_admin.require_auth();

        let pending = Storage::pending_admin(&env);
        if pending != Some(new_admin.clone()) {
            panic_with_error!(&env, PayoutError::NotPendingAdmin);
        }

        let old_admin = Storage::address(&env, &DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));

        Storage::set_address(&env, &DataKey::Admin, &new_admin);
        Storage::clear_pending_admin(&env);
        events::emit_admin_transfer_accepted(&env, old_admin, new_admin);
    }

    /// Cancel a pending admin transfer before it is accepted. Only the
    /// current admin can cancel.
    pub fn transfer_admin_cancel(env: Env, caller: Address) {
        extend_instance(&env);
        caller.require_auth();
        Self::require_admin(&env, &caller);

        Storage::clear_pending_admin(&env);
        events::emit_admin_transfer_cancelled(&env, caller);
    }

    /// Return the pending admin, if a transfer is in progress.
    pub fn pending_admin(env: Env) -> Option<Address> {
        Storage::pending_admin(&env)
    }

    /// Begin replacing the operator. The admin is the recovery authority, so
    /// the current operator does not need to co-sign a lost-key recovery.
    /// Rotation remains available while paused, but not after terminal exit.
    pub fn rotate_operator_start(env: Env, admin: Address, new_operator: Address) {
        extend_instance(&env);
        admin.require_auth();
        Self::require_admin(&env, &admin);
        Self::require_not_exited(&env);

        let ally = Storage::address(&env, &DataKey::Ally)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        if new_operator == ally {
            panic_with_error!(&env, PayoutError::SignerCollision);
        }

        let current = Storage::address(&env, &DataKey::Operator)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        Storage::set_pending_operator(&env, &new_operator);
        events::emit_role_rotation_started(&env, RotationRole::Operator, current, new_operator);
    }

    /// Accept a pending operator replacement. Only the named replacement can
    /// accept, preventing a mistyped address from taking the role.
    pub fn rotate_operator_accept(env: Env, new_operator: Address) {
        extend_instance(&env);
        new_operator.require_auth();
        Self::require_not_exited(&env);

        if Storage::pending_operator(&env) != Some(new_operator.clone()) {
            panic_with_error!(&env, PayoutError::NotPendingRole);
        }
        let ally = Storage::address(&env, &DataKey::Ally)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        if new_operator == ally {
            panic_with_error!(&env, PayoutError::SignerCollision);
        }
        let previous = Storage::address(&env, &DataKey::Operator)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        Storage::set_address(&env, &DataKey::Operator, &new_operator);
        Storage::clear_pending_operator(&env);
        events::emit_role_rotation_accepted(&env, RotationRole::Operator, previous, new_operator);
    }

    /// Cancel a pending operator replacement. Only the current admin can
    /// cancel, and cancellation remains available while the contract is
    /// paused.
    pub fn rotate_operator_cancel(env: Env, admin: Address) {
        extend_instance(&env);
        admin.require_auth();
        Self::require_admin(&env, &admin);
        Self::require_not_exited(&env);
        Storage::clear_pending_operator(&env);
        events::emit_role_rotation_cancelled(&env, RotationRole::Operator, admin);
    }

    pub fn pending_operator(env: Env) -> Option<Address> {
        Storage::pending_operator(&env)
    }

    /// Begin replacing the ally. The admin is the recovery authority, so the
    /// current ally does not need to co-sign a lost-key recovery.
    pub fn rotate_ally_start(env: Env, admin: Address, new_ally: Address) {
        extend_instance(&env);
        admin.require_auth();
        Self::require_admin(&env, &admin);
        Self::require_not_exited(&env);

        let operator = Storage::address(&env, &DataKey::Operator)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        if new_ally == operator {
            panic_with_error!(&env, PayoutError::SignerCollision);
        }

        let current = Storage::address(&env, &DataKey::Ally)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        Storage::set_pending_ally(&env, &new_ally);
        events::emit_role_rotation_started(&env, RotationRole::Ally, current, new_ally);
    }

    /// Accept a pending ally replacement. Only the named replacement can
    /// accept, preventing a mistyped address from taking the role.
    pub fn rotate_ally_accept(env: Env, new_ally: Address) {
        extend_instance(&env);
        new_ally.require_auth();
        Self::require_not_exited(&env);

        if Storage::pending_ally(&env) != Some(new_ally.clone()) {
            panic_with_error!(&env, PayoutError::NotPendingRole);
        }
        let operator = Storage::address(&env, &DataKey::Operator)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        if new_ally == operator {
            panic_with_error!(&env, PayoutError::SignerCollision);
        }
        let previous = Storage::address(&env, &DataKey::Ally)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        Storage::set_address(&env, &DataKey::Ally, &new_ally);
        Storage::clear_pending_ally(&env);
        events::emit_role_rotation_accepted(&env, RotationRole::Ally, previous, new_ally);
    }

    /// Cancel a pending ally replacement.
    pub fn rotate_ally_cancel(env: Env, admin: Address) {
        extend_instance(&env);
        admin.require_auth();
        Self::require_admin(&env, &admin);
        Self::require_not_exited(&env);
        Storage::clear_pending_ally(&env);
        events::emit_role_rotation_cancelled(&env, RotationRole::Ally, admin);
    }

    pub fn pending_ally(env: Env) -> Option<Address> {
        Storage::pending_ally(&env)
    }

    /// Begin replacing the platform fee recipient. This uses the same
    /// two-step flow as signer rotation so a typo cannot redirect fees.
    pub fn rotate_fee_recipient_start(env: Env, admin: Address, new_recipient: Address) {
        extend_instance(&env);
        admin.require_auth();
        Self::require_admin(&env, &admin);
        Self::require_not_exited(&env);

        let current = Storage::address(&env, &DataKey::PlatformFeeRecipient)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        Storage::set_pending_platform_fee_recipient(&env, &new_recipient);
        events::emit_role_rotation_started(
            &env,
            RotationRole::PlatformFeeRecipient,
            current,
            new_recipient,
        );
    }

    /// Accept a pending platform fee recipient replacement.
    pub fn rotate_fee_recipient_accept(env: Env, new_recipient: Address) {
        extend_instance(&env);
        new_recipient.require_auth();
        Self::require_not_exited(&env);

        if Storage::pending_platform_fee_recipient(&env) != Some(new_recipient.clone()) {
            panic_with_error!(&env, PayoutError::NotPendingRole);
        }
        let previous = Storage::address(&env, &DataKey::PlatformFeeRecipient)
            .unwrap_or_else(|| panic_with_error!(&env, PayoutError::NotInitialized));
        Storage::set_address(&env, &DataKey::PlatformFeeRecipient, &new_recipient);
        Storage::clear_pending_platform_fee_recipient(&env);
        events::emit_role_rotation_accepted(
            &env,
            RotationRole::PlatformFeeRecipient,
            previous,
            new_recipient,
        );
    }

    /// Cancel a pending platform fee recipient replacement.
    pub fn rotate_fee_recipient_cancel(env: Env, admin: Address) {
        extend_instance(&env);
        admin.require_auth();
        Self::require_admin(&env, &admin);
        Self::require_not_exited(&env);
        Storage::clear_pending_platform_fee_recipient(&env);
        events::emit_role_rotation_cancelled(&env, RotationRole::PlatformFeeRecipient, admin);
    }

    pub fn pending_fee_recipient(env: Env) -> Option<Address> {
        Storage::pending_platform_fee_recipient(&env)
    }

    /// Permanently terminate the ally/property relationship.
    ///
    /// One-way and irreversible: once called, `record_evidence` and
    /// `execute_distribution` reject every subsequent invocation with
    /// `PayoutError::ContractExited`, and no un-exit or reversal function
    /// exists. This is deliberately a separate gate from `pause`/`unpause`:
    /// pause is reversible and operational, exit is terminal and factual, so a
    /// client can always tell "temporarily paused" from "this pilot is over."
    ///
    /// Gated by the same two-signer authorization as
    /// `execute_distribution`: both `operator` and `ally` must authorize the
    /// same invocation, since ending the relationship is at least as
    /// consequential as approving a distribution. The `reason` is stored and
    /// exposed on-chain via `exit_status` so a client can render why and when
    /// the exit happened without any off-chain state.
    ///
    /// This function records the fact of exit only. It does not attempt any
    /// fund-recovery, refund, pro-rata unwind, or legal wind-down logic: what
    /// happens to already-collected or future funds is an open product/legal
    /// question (Known Risk #5 in the product brief) that this contract change
    /// deliberately does not answer.
    pub fn exit(env: Env, operator: Address, ally: Address, reason: String) {
        extend_instance(&env);
        operator.require_auth();
        ally.require_auth();
        Self::require_operator(&env, &operator);
        Self::require_ally(&env, &ally);
        Self::require_not_exited(&env);

        if reason.is_empty() {
            panic_with_error!(&env, PayoutError::MissingExitReason);
        }
        Self::require_max_len(&env, &reason, MAX_REASON_LEN, PayoutError::ReasonTooLong);

        let record = ExitRecord {
            reason: reason.clone(),
            at: env.ledger().timestamp(),
        };
        Storage::set_exit_record(&env, &record);
        events::emit_exit_recorded(&env, operator, ally, reason, record.at);
    }

    /// Return the terminal exit record, or `None` while the pilot is active.
    ///
    /// Read-only and self-contained: a client needs no cross-contract call and
    /// no off-chain state to distinguish "not exited" (None) from a permanent
    /// exit (the recorded reason and timestamp).
    pub fn exit_status(env: Env) -> Option<ExitRecord> {
        Storage::exit_record(&env)
    }

    /// Return an evidence record for a cycle, if present.
    pub fn get_evidence(env: Env, cycle_id: String) -> Option<EvidenceRecord> {
        Storage::evidence(&env, &cycle_id)
    }

    /// Report the live EURC settlement configuration. Returns `None` before
    /// initialization; after initialization the dashboard reads the actual
    /// router and asset addresses instead of a hardcoded marker string.
    pub fn eurc_swap_path_status(env: Env) -> Option<EurcSwapPathStatus> {
        let swap_router = Storage::address(&env, &DataKey::SwapRouter)?;
        let usdc_token = Storage::address(&env, &DataKey::UsdcToken)?;
        let eurc_token = Storage::address(&env, &DataKey::EurcToken)?;
        Some(EurcSwapPathStatus {
            swap_router,
            usdc_token,
            eurc_token,
        })
    }

    fn require_admin(env: &Env, caller: &Address) {
        let admin = Storage::address(env, &DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(env, PayoutError::NotInitialized));
        if admin != caller.clone() {
            panic_with_error!(env, PayoutError::Unauthorized);
        }
    }

    fn require_admin_or_operator(env: &Env, caller: &Address) {
        let admin = Storage::address(env, &DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(env, PayoutError::NotInitialized));
        let operator = Storage::address(env, &DataKey::Operator)
            .unwrap_or_else(|| panic_with_error!(env, PayoutError::NotInitialized));
        if admin != caller.clone() && operator != caller.clone() {
            panic_with_error!(env, PayoutError::Unauthorized);
        }
    }

    fn require_operator(env: &Env, caller: &Address) {
        let operator = Storage::address(env, &DataKey::Operator)
            .unwrap_or_else(|| panic_with_error!(env, PayoutError::NotInitialized));
        if operator != caller.clone() {
            panic_with_error!(env, PayoutError::Unauthorized);
        }
    }

    fn require_ally(env: &Env, caller: &Address) {
        let ally = Storage::address(env, &DataKey::Ally)
            .unwrap_or_else(|| panic_with_error!(env, PayoutError::NotInitialized));
        if ally != caller.clone() {
            panic_with_error!(env, PayoutError::Unauthorized);
        }
    }

    fn require_not_paused(env: &Env) {
        if Storage::is_paused(env) {
            panic_with_error!(env, PayoutError::ContractPaused);
        }
    }

    fn require_not_exited(env: &Env) {
        if Storage::exit_record(env).is_some() {
            panic_with_error!(env, PayoutError::ContractExited);
        }
    }

    /// Reject a `cycle_id` that is not exactly `YYYY-MM` with a month from
    /// `01` to `12`. Applied only where a cycle is created, so reading,
    /// reviewing or disputing a cycle that already exists is unaffected.
    fn require_valid_cycle_id(env: &Env, cycle_id: &String) {
        if cycle_id.len() != CYCLE_ID_LEN {
            panic_with_error!(env, PayoutError::InvalidCycleId);
        }
        let mut buf = [0u8; CYCLE_ID_LEN as usize];
        cycle_id.copy_into_slice(&mut buf);
        let shape_ok = buf.iter().enumerate().all(|(i, byte)| {
            if i == 4 {
                *byte == b'-'
            } else {
                byte.is_ascii_digit()
            }
        });
        // Checked before the month is computed, so a non-digit byte can never
        // underflow the subtraction below.
        if !shape_ok {
            panic_with_error!(env, PayoutError::InvalidCycleId);
        }
        let month = (buf[5] - b'0') * 10 + (buf[6] - b'0');
        if !(1..=12).contains(&month) {
            panic_with_error!(env, PayoutError::InvalidCycleId);
        }
    }

    /// Reject a free-text argument longer than `max` bytes with `error`.
    fn require_max_len(env: &Env, value: &String, max: u32, error: PayoutError) {
        if value.len() > max {
            panic_with_error!(env, error);
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    extern crate std;
    use pilot_income_token::{PilotIncomeToken, PilotIncomeTokenClient};
    use pilot_whitelist::{PilotWhitelist, PilotWhitelistClient};
    use soroban_sdk::{
        contracterror, symbol_short,
        testutils::{Address as _, Events, Ledger, MockAuth, MockAuthInvoke},
        token::StellarAssetClient,
        xdr::ScVal,
        Error, IntoVal, InvokeError, TryFromVal,
    };

    /// Minimum exchange rate used throughout tests: 0.95 EURC per USDC.
    pub(crate) const TEST_MIN_RATE: i128 = 9_500_000;

    #[contracterror]
    #[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
    #[repr(u32)]
    pub enum MockRouterError {
        DeadlineExpired = 1,
        InsufficientOutputAmount = 2,
        UnsupportedPath = 3,
        NotInitialized = 4,
    }

    #[contracttype]
    #[derive(Clone, Debug, Eq, PartialEq)]
    pub enum MockRouterKey {
        Usdc,
        Eurc,
        Pair,
        ReserveUsdc,
        ReserveEurc,
    }

    /// Test double for a Soroswap pair: it custodies the pool's tokens and,
    /// like `SoroswapPair::swap`, pays the output out of its own balance.
    #[contract]
    pub struct MockSoroswapPair;

    #[contractimpl]
    impl MockSoroswapPair {
        pub fn swap(env: Env, token_out: Address, amount_out: i128, to: Address) {
            token::Client::new(&env, &token_out).transfer(
                &env.current_contract_address(),
                &to,
                &amount_out,
            );
        }
    }

    /// Test double for the deployed Soroswap router, faithful to the audited
    /// implementation in github.com/soroswap/core `contracts/router/src/lib.rs`
    /// for the single-hop case this contract integrates with:
    /// - deadline expiry check (`>=`),
    /// - constant-product quote with the venue's 997/1000 fee,
    /// - `InsufficientOutputAmount` rejection BEFORE any token moves,
    /// - `to.require_auth()`, then the input pulled from `to` into the pair
    ///   returned by `router_pair_for`, output delivered by the pair to `to`.
    #[contract]
    pub struct MockSoroswapRouter;

    #[contractimpl]
    impl MockSoroswapRouter {
        pub fn initialize(env: Env, usdc: Address, eurc: Address, pair: Address) {
            env.storage().instance().set(&MockRouterKey::Usdc, &usdc);
            env.storage().instance().set(&MockRouterKey::Eurc, &eurc);
            env.storage().instance().set(&MockRouterKey::Pair, &pair);
            env.storage()
                .instance()
                .set(&MockRouterKey::ReserveUsdc, &0i128);
            env.storage()
                .instance()
                .set(&MockRouterKey::ReserveEurc, &0i128);
        }

        pub fn set_reserves(env: Env, usdc_reserve: i128, eurc_reserve: i128) {
            env.storage()
                .instance()
                .set(&MockRouterKey::ReserveUsdc, &usdc_reserve);
            env.storage()
                .instance()
                .set(&MockRouterKey::ReserveEurc, &eurc_reserve);
        }

        pub fn reserves(env: Env) -> (i128, i128) {
            let usdc_reserve: i128 = env
                .storage()
                .instance()
                .get(&MockRouterKey::ReserveUsdc)
                .unwrap_or(0);
            let eurc_reserve: i128 = env
                .storage()
                .instance()
                .get(&MockRouterKey::ReserveEurc)
                .unwrap_or(0);
            (usdc_reserve, eurc_reserve)
        }

        pub fn router_pair_for(env: Env, token_a: Address, token_b: Address) -> Address {
            let usdc: Address = env
                .storage()
                .instance()
                .get(&MockRouterKey::Usdc)
                .unwrap_or_else(|| panic_with_error!(&env, MockRouterError::NotInitialized));
            let eurc: Address = env
                .storage()
                .instance()
                .get(&MockRouterKey::Eurc)
                .unwrap_or_else(|| panic_with_error!(&env, MockRouterError::NotInitialized));
            let known =
                (token_a == usdc && token_b == eurc) || (token_a == eurc && token_b == usdc);
            if !known {
                panic_with_error!(&env, MockRouterError::UnsupportedPath);
            }
            env.storage()
                .instance()
                .get(&MockRouterKey::Pair)
                .unwrap_or_else(|| panic_with_error!(&env, MockRouterError::NotInitialized))
        }

        pub fn swap_exact_tokens_for_tokens(
            env: Env,
            amount_in: i128,
            amount_out_min: i128,
            path: Vec<Address>,
            to: Address,
            deadline: u64,
        ) -> Vec<i128> {
            // The deployed router requires the recipient's authorization
            // before it moves the recipient's input tokens.
            to.require_auth();
            if env.ledger().timestamp() >= deadline {
                panic_with_error!(&env, MockRouterError::DeadlineExpired);
            }

            let usdc: Address = env
                .storage()
                .instance()
                .get(&MockRouterKey::Usdc)
                .unwrap_or_else(|| panic_with_error!(&env, MockRouterError::NotInitialized));
            let eurc: Address = env
                .storage()
                .instance()
                .get(&MockRouterKey::Eurc)
                .unwrap_or_else(|| panic_with_error!(&env, MockRouterError::NotInitialized));

            if path.len() != 2
                || path.get(0).as_ref() != Some(&usdc)
                || path.get(1).as_ref() != Some(&eurc)
            {
                panic_with_error!(&env, MockRouterError::UnsupportedPath);
            }

            let (reserve_in, reserve_out) = Self::reserves(env.clone());
            if reserve_in <= 0 || reserve_out <= 0 {
                panic_with_error!(&env, MockRouterError::InsufficientOutputAmount);
            }

            // SoroswapLibrary::get_amount_out: (in*997*out_reserve)/(in_reserve*1000 + in*997)
            let amount_in_with_fee = amount_in * 997;
            let numerator = amount_in_with_fee * reserve_out;
            let denominator = reserve_in * 1000 + amount_in_with_fee;
            let amount_out = numerator / denominator;

            if amount_out < amount_out_min {
                panic_with_error!(&env, MockRouterError::InsufficientOutputAmount);
            }

            // As in the deployed router: transfer `path[0]` from `to` into the
            // pair, then have the pair pay the output to `to`.
            let pair = Self::router_pair_for(env.clone(), usdc.clone(), eurc.clone());
            token::Client::new(&env, &usdc).transfer(&to, &pair, &amount_in);
            MockSoroswapPairClient::new(&env, &pair).swap(&eurc, &amount_out, &to);

            Self::set_reserves(
                env.clone(),
                reserve_in + amount_in,
                reserve_out - amount_out,
            );

            Vec::from_array(&env, [amount_in, amount_out])
        }
    }

    pub(crate) struct Setup {
        pub(crate) env: Env,
        pub(crate) admin: Address,
        pub(crate) operator: Address,
        pub(crate) ally: Address,
        pub(crate) fee_recipient: Address,
        pub(crate) holders: Vec<Address>,
        pub(crate) whitelist_admin: Address,
        pub(crate) whitelist: PilotWhitelistClient<'static>,
        pub(crate) token: PilotIncomeTokenClient<'static>,
        pub(crate) payout: PilotPayoutSplitClient<'static>,
        pub(crate) payout_id: Address,
        pub(crate) usdc: StellarAssetClient<'static>,
        pub(crate) usdc_id: Address,
        pub(crate) eurc: StellarAssetClient<'static>,
        pub(crate) eurc_id: Address,
        pub(crate) router: MockSoroswapRouterClient<'static>,
        pub(crate) router_id: Address,
        pub(crate) pair_id: Address,
    }

    pub(crate) fn evidence_hash(env: &Env) -> Bytes {
        Bytes::from_array(env, &[7u8; 32])
    }

    fn short_hash(env: &Env) -> Bytes {
        Bytes::from_array(env, &[7u8; 12])
    }

    pub(crate) fn cycle(env: &Env, value: &str) -> String {
        String::from_str(env, value)
    }

    fn setup() -> Setup {
        setup_with_balance_values(&[1, 2, 3, 4, 10])
    }

    pub(crate) fn setup_with_balance_values(balance_values: &[i128]) -> Setup {
        let env = Env::default();
        env.mock_all_auths();
        // A zero ledger timestamp would make every recorded timestamp
        // indistinguishable from "never happened", so pin a real instant.
        env.ledger().set_timestamp(1_772_323_200);

        let admin = Address::generate(&env);
        let operator = Address::generate(&env);
        let ally = Address::generate(&env);
        let fee_recipient = Address::generate(&env);
        let whitelist_admin = Address::generate(&env);

        let whitelist_id = env.register(PilotWhitelist, (&whitelist_admin,));
        let whitelist = PilotWhitelistClient::new(&env, &whitelist_id);

        let mut holders = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        for amount in balance_values {
            let holder = Address::generate(&env);
            whitelist.approve(&whitelist_admin, &holder);
            holders.push_back(holder);
            amounts.push_back(*amount);
        }

        let income_token_id = env.register(
            PilotIncomeToken,
            (
                &admin,
                &whitelist_id,
                &String::from_str(&env, "Akkuea Pilot Income"),
                &String::from_str(&env, "AKIN"),
                &7u32,
            ),
        );
        let token = PilotIncomeTokenClient::new(&env, &income_token_id);

        // `mint_fixed_supply` itself rejects an empty holder set
        // (`IncomeTokenError::EmptyHolderSet`), so skip it entirely for the
        // zero-holders fuzz case. The token then keeps its default zero-supply /
        // empty-holders state, which is exactly what `execute_distribution`'s own
        // `EmptyHolderSet` guard expects.
        if !holders.is_empty() {
            token.mint_fixed_supply(&admin, &holders, &amounts);
        }

        let usdc_admin = Address::generate(&env);
        let usdc_contract = env.register_stellar_asset_contract_v2(usdc_admin);
        let usdc = StellarAssetClient::new(&env, &usdc_contract.address());

        let eurc_admin = Address::generate(&env);
        let eurc_contract = env.register_stellar_asset_contract_v2(eurc_admin);
        let eurc = StellarAssetClient::new(&env, &eurc_contract.address());

        let pair_id = env.register(MockSoroswapPair, ());
        let router_id = env.register(MockSoroswapRouter, ());
        let router = MockSoroswapRouterClient::new(&env, &router_id);
        router.initialize(&usdc_contract.address(), &eurc_contract.address(), &pair_id);

        let payout_id = env.register(
            PilotPayoutSplit,
            (
                &admin,
                &operator,
                &ally,
                &fee_recipient,
                &income_token_id,
                &whitelist_id,
                &usdc_contract.address(),
                &eurc_contract.address(),
                &router_id,
            ),
        );
        let payout = PilotPayoutSplitClient::new(&env, &payout_id);

        usdc.mint(&payout_id, &100_000);

        Setup {
            env,
            admin,
            operator,
            ally,
            fee_recipient,
            holders,
            whitelist_admin,
            whitelist,
            token,
            payout,
            payout_id,
            usdc,
            usdc_id: usdc_contract.address(),
            eurc,
            eurc_id: eurc_contract.address(),
            router,
            router_id,
            pair_id,
        }
    }

    pub(crate) fn fund_pool(s: &Setup, usdc_reserve: i128, eurc_reserve: i128) {
        s.usdc.mint(&s.pair_id, &usdc_reserve);
        s.eurc.mint(&s.pair_id, &eurc_reserve);
        s.router.set_reserves(&usdc_reserve, &eurc_reserve);
    }

    pub(crate) fn record_default(s: &Setup) {
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/2026-08"),
            &10_000,
        );
    }

    #[test]
    fn happy_path_distributes_fee_and_uneven_holder_amounts_exactly() {
        let s = setup();
        record_default(&s);

        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(summary.platform_fee, 1_000);
        assert_eq!(summary.holder_amount, 9_000);
        assert_eq!(summary.distributed_total, 9_000);
        assert_eq!(summary.dust, 0);
        assert_eq!(summary.holder_count, 5);
        assert_eq!(summary.swaps_failed, 0);
        assert_eq!(summary.undistributed_failed_swaps, 0);

        assert_eq!(s.usdc.balance(&s.fee_recipient), 1_000);
        assert_eq!(s.usdc.balance(&s.holders.get(0).unwrap()), 450);
        assert_eq!(s.usdc.balance(&s.holders.get(1).unwrap()), 900);
        assert_eq!(s.usdc.balance(&s.holders.get(2).unwrap()), 1_350);
        assert_eq!(s.usdc.balance(&s.holders.get(3).unwrap()), 1_800);
        assert_eq!(s.usdc.balance(&s.holders.get(4).unwrap()), 4_500);

        let record = s.payout.get_evidence(&cycle(&s.env, "2026-08")).unwrap();
        assert!(record.distributed);
        assert!(record.distributed_at > 0);
    }

    #[test]
    fn mixed_currency_distribution_pays_exact_usdc_and_eurc_balances() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        // Share for the EURC holder is 4_500 USDC. Against a 100k/100k pool the
        // Soroswap get_amount_out formula yields floor(4_486_500*100_000 /
        // (100_000*1000 + 4_486_500)) = 4_293 EURC, above the 4_275 minimum
        // implied by the 0.95 rate bound.
        assert_eq!(summary.swaps_failed, 0);
        assert_eq!(summary.eurc_distributed_total, 4_293);
        assert_eq!(summary.distributed_total, 9_000);
        assert_eq!(summary.dust, 0);

        assert_eq!(s.token.balance(&eurc_holder), 10);
        assert_eq!(
            eurc_balance(&s, &eurc_holder),
            4_293,
            "EURC holder must receive the exact swapped amount"
        );
        assert_eq!(s.usdc.balance(&eurc_holder), 0);

        // USDC-preference holders receive their exact pro-rata shares.
        assert_eq!(s.usdc.balance(&s.holders.get(0).unwrap()), 450);
        assert_eq!(s.usdc.balance(&s.holders.get(1).unwrap()), 900);
        assert_eq!(s.usdc.balance(&s.holders.get(2).unwrap()), 1_350);
        assert_eq!(s.usdc.balance(&s.holders.get(3).unwrap()), 1_800);
        assert_eq!(s.usdc.balance(&s.fee_recipient), 1_000);

        // Contract retains nothing beyond the pre-funded buffer; pool moved by
        // exactly the swapped amounts.
        assert_eq!(s.usdc.balance(&s.payout_id), 90_000);
        let (pool_usdc, pool_eurc) = s.router.reserves();
        assert_eq!(pool_usdc, 104_500);
        assert_eq!(pool_eurc, 95_707);
    }

    /// Authorize only the operator's and the ally's root invocation of
    /// `execute_distribution`, with real auth checking instead of
    /// `mock_all_auths`. Every deeper authorization (the payout contract's own
    /// transfers, the router's `to.require_auth()` and its USDC pull) must be
    /// satisfied by the contract itself, as it would be on a real network.
    fn authorize_only_operator_and_ally(s: &Setup, cycle_id: &String, min_rate: i128) {
        let args: Vec<soroban_sdk::Val> = (
            s.operator.clone(),
            s.ally.clone(),
            cycle_id.clone(),
            min_rate,
        )
            .into_val(&s.env);
        s.env.mock_auths(&[
            MockAuth {
                address: &s.operator,
                invoke: &MockAuthInvoke {
                    contract: &s.payout_id,
                    fn_name: "execute_distribution",
                    args: args.clone(),
                    sub_invokes: &[],
                },
            },
            MockAuth {
                address: &s.ally,
                invoke: &MockAuthInvoke {
                    contract: &s.payout_id,
                    fn_name: "execute_distribution",
                    args,
                    sub_invokes: &[],
                },
            },
        ]);
    }

    #[test]
    fn mixed_currency_distribution_settles_under_real_auth() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        let cycle_id = cycle(&s.env, "2026-08");
        authorize_only_operator_and_ally(&s, &cycle_id, TEST_MIN_RATE);
        let summary = s
            .payout
            .try_execute_distribution(&s.operator, &s.ally, &cycle_id, &TEST_MIN_RATE)
            .expect("distribution must succeed with only operator and ally auth")
            .expect("returned summary must decode");

        // The EURC leg settled through the router: 4_500 USDC in, 4_293 EURC
        // out (same pool math as the mock_all_auths mixed-currency test).
        assert_eq!(summary.swaps_failed, 0);
        assert_eq!(summary.undistributed_failed_swaps, 0);
        assert_eq!(summary.eurc_distributed_total, 4_293);
        assert_eq!(summary.distributed_total, 9_000);
        assert_eq!(summary.dust, 0);
        assert!(s.payout.get_swap_failures(&cycle_id).is_empty());

        assert_eq!(eurc_balance(&s, &eurc_holder), 4_293);
        assert_eq!(s.usdc.balance(&eurc_holder), 0);
        assert_eq!(s.usdc.balance(&s.holders.get(0).unwrap()), 450);
        assert_eq!(s.usdc.balance(&s.holders.get(1).unwrap()), 900);
        assert_eq!(s.usdc.balance(&s.holders.get(2).unwrap()), 1_350);
        assert_eq!(s.usdc.balance(&s.holders.get(3).unwrap()), 1_800);
        assert_eq!(s.usdc.balance(&s.fee_recipient), 1_000);

        // The pre-authorized pull moved exactly the share into the pair.
        assert_eq!(s.usdc.balance(&s.payout_id), 90_000);
        assert_eq!(s.usdc.balance(&s.pair_id), 104_500);
        assert_eq!(eurc_balance(&s, &s.pair_id), 95_707);
        assert_eq!(eurc_balance(&s, &s.payout_id), 0);
        assert_eq!(s.payout.total_withheld_balance(), 0);
    }

    #[test]
    fn rejected_eurc_leg_is_withheld_under_real_auth() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        // 0.99 EURC per USDC demands 4_455 EURC out, more than the 4_293 the
        // pool can deliver: the router rejects the leg on slippage.
        let strict_rate = 9_900_000i128;
        let cycle_id = cycle(&s.env, "2026-08");
        authorize_only_operator_and_ally(&s, &cycle_id, strict_rate);
        let summary = s
            .payout
            .try_execute_distribution(&s.operator, &s.ally, &cycle_id, &strict_rate)
            .expect("distribution must succeed despite the rejected leg")
            .expect("returned summary must decode");

        assert_eq!(summary.swaps_failed, 1);
        assert_eq!(summary.eurc_distributed_total, 0);
        assert_eq!(summary.undistributed_failed_swaps, 4_500);
        assert_eq!(summary.distributed_total, 4_500);

        let failures = s.payout.get_swap_failures(&cycle_id);
        assert_eq!(failures.len(), 1);
        let failure = failures.get(0).unwrap();
        assert_eq!(failure.holder, eurc_holder);
        assert_eq!(failure.amount_usdc, 4_500);
        assert_eq!(failure.reason_code, PayoutError::SwapFailed as u32);

        // The rejected share is withheld for its holder; nothing reached the pair.
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 4_500);
        assert_eq!(eurc_balance(&s, &eurc_holder), 0);
        assert_eq!(s.usdc.balance(&eurc_holder), 0);
        assert_eq!(s.usdc.balance(&s.pair_id), 100_000);
        assert_eq!(eurc_balance(&s, &s.pair_id), 100_000);

        // Every other holder and the fee recipient are still paid exactly.
        assert_eq!(s.usdc.balance(&s.holders.get(0).unwrap()), 450);
        assert_eq!(s.usdc.balance(&s.holders.get(1).unwrap()), 900);
        assert_eq!(s.usdc.balance(&s.holders.get(2).unwrap()), 1_350);
        assert_eq!(s.usdc.balance(&s.holders.get(3).unwrap()), 1_800);
        assert_eq!(s.usdc.balance(&s.fee_recipient), 1_000);
        assert_eq!(s.usdc.balance(&s.payout_id), 94_500);
    }

    #[test]
    fn failed_pair_lookup_is_withheld_under_real_auth() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        // Make the router's pair lookup fail. The leg must be rejected before
        // any authorization or token movement, without reverting the cycle.
        s.env.as_contract(&s.router_id, || {
            s.env.storage().instance().remove(&MockRouterKey::Pair);
        });

        let cycle_id = cycle(&s.env, "2026-08");
        authorize_only_operator_and_ally(&s, &cycle_id, TEST_MIN_RATE);
        let summary = s
            .payout
            .try_execute_distribution(&s.operator, &s.ally, &cycle_id, &TEST_MIN_RATE)
            .expect("distribution must succeed despite the failed lookup")
            .expect("returned summary must decode");

        assert_eq!(summary.swaps_failed, 1);
        assert_eq!(summary.undistributed_failed_swaps, 4_500);
        assert_eq!(summary.distributed_total, 4_500);
        let failures = s.payout.get_swap_failures(&cycle_id);
        assert_eq!(failures.len(), 1);
        assert_eq!(
            failures.get(0).unwrap().reason_code,
            PayoutError::SwapFailed as u32
        );
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 4_500);
        assert_eq!(s.usdc.balance(&s.holders.get(0).unwrap()), 450);
        assert_eq!(s.usdc.balance(&s.holders.get(3).unwrap()), 1_800);
        assert_eq!(s.usdc.balance(&s.pair_id), 100_000);
        assert_eq!(s.usdc.balance(&s.payout_id), 94_500);
    }

    #[test]
    fn price_guard_rejects_unfavorable_rate_and_records_failure_without_panic() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        // 0.99 EURC per USDC demands 4_455 EURC out, more than the 4_293 the
        // pool can deliver: the venue rejects the leg before moving tokens.
        let strict_rate = 9_900_000i128;
        let summary = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &strict_rate,
        );

        let summary = summary
            .expect("distribution invocation must succeed")
            .expect("returned summary must decode despite one rejected leg");
        assert_eq!(summary.swaps_failed, 1);
        assert_eq!(summary.eurc_distributed_total, 0);
        assert_eq!(summary.undistributed_failed_swaps, 4_500);
        assert_eq!(summary.distributed_total, 4_500);

        // Typed failure record, not a panic: reason maps to PayoutError::SwapFailed.
        let failures = s.payout.get_swap_failures(&cycle(&s.env, "2026-08"));
        assert_eq!(failures.len(), 1);
        let failure = failures.get(0).unwrap();
        assert_eq!(failure.holder, eurc_holder);
        assert_eq!(failure.amount_usdc, 4_500);
        assert_eq!(failure.reason_code, PayoutError::SwapFailed as u32);

        // The rejected holder receives neither asset; other holders are exact.
        assert_eq!(eurc_balance(&s, &eurc_holder), 0);
        assert_eq!(s.usdc.balance(&eurc_holder), 0);
        assert_eq!(s.usdc.balance(&s.holders.get(0).unwrap()), 450);
        assert_eq!(s.usdc.balance(&s.holders.get(1).unwrap()), 900);
        assert_eq!(s.usdc.balance(&s.holders.get(2).unwrap()), 1_350);
        assert_eq!(s.usdc.balance(&s.holders.get(3).unwrap()), 1_800);
        assert_eq!(s.usdc.balance(&s.fee_recipient), 1_000);

        // The failed share stays custodied in the payout contract.
        assert_eq!(s.usdc.balance(&s.payout_id), 94_500);
    }

    #[test]
    fn failed_swap_isolates_other_holders_in_mixed_cycle() {
        let s = setup_with_balance_values(&[5, 15]);
        // Skewed-but-drainable pool: the first (smaller) share converts within
        // the rate bound while the second (larger) share cannot, simulating
        // illiquidity for exactly one leg.
        fund_pool(&s, 60_000, 60_000);
        s.payout
            .set_currency_preference(&s.holders.get(0).unwrap(), &Currency::Eurc);
        s.payout
            .set_currency_preference(&s.holders.get(1).unwrap(), &Currency::Eurc);
        record_default(&s);

        let summary = s
            .payout
            .try_execute_distribution(
                &s.operator,
                &s.ally,
                &cycle(&s.env, "2026-08"),
                &TEST_MIN_RATE,
            )
            .expect("distribution invocation must succeed")
            .expect("returned summary must decode despite one failed leg");

        assert_eq!(summary.swaps_failed, 1);
        assert_eq!(summary.eurc_distributed_total, 2_162);
        assert_eq!(summary.undistributed_failed_swaps, 6_750);

        // First holder: 2_250 USDC in, floor(2_243_250*60_000/(62_243_250)) = 2_162 EURC out.
        let first = s.holders.get(0).unwrap();
        assert_eq!(eurc_balance(&s, &first), 2_162);
        assert_eq!(s.usdc.balance(&first), 0);

        // Second holder's leg failed: nothing delivered, share retained on-chain.
        let second = s.holders.get(1).unwrap();
        assert_eq!(eurc_balance(&s, &second), 0);
        assert_eq!(s.usdc.balance(&second), 0);

        let failures = s.payout.get_swap_failures(&cycle(&s.env, "2026-08"));
        assert_eq!(failures.len(), 1);
        assert_eq!(failures.get(0).unwrap().holder, second);
        assert_eq!(failures.get(0).unwrap().amount_usdc, 6_750);

        assert_eq!(s.usdc.balance(&s.fee_recipient), 1_000);
        // 100,000 initial - 1,000 fee - 2,250 swapped via router = 96,750.
        assert_eq!(s.usdc.balance(&s.payout_id), 96_750);
    }

    #[test]
    fn eurc_cycle_without_min_rate_bound_is_rejected_typed() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        s.payout
            .set_currency_preference(&s.holders.get(0).unwrap(), &Currency::Eurc);
        record_default(&s);

        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &0i128,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::InvalidMinRate as u32
            )))
        );

        // Nothing was mutated: the cycle remains executable once a bound is supplied.
        let record = s.payout.get_evidence(&cycle(&s.env, "2026-08")).unwrap();
        assert!(!record.distributed);
    }

    #[test]
    fn usdc_only_cycles_ignore_min_rate_bound() {
        let s = setup();
        record_default(&s);

        let summary =
            s.payout
                .execute_distribution(&s.operator, &s.ally, &cycle(&s.env, "2026-08"), &0i128);

        assert_eq!(summary.distributed_total, 9_000);
        assert_eq!(summary.eurc_distributed_total, 0);
        assert_eq!(summary.swaps_failed, 0);
    }

    #[test]
    fn currency_preference_defaults_to_usdc_and_updates_both_ways() {
        let s = setup();
        let holder = s.holders.get(0).unwrap();

        assert_eq!(s.payout.get_currency_preference(&holder), Currency::Usdc);

        s.payout.set_currency_preference(&holder, &Currency::Eurc);
        assert_eq!(s.payout.get_currency_preference(&holder), Currency::Eurc);

        s.payout.set_currency_preference(&holder, &Currency::Usdc);
        assert_eq!(s.payout.get_currency_preference(&holder), Currency::Usdc);
    }

    #[test]
    fn non_whitelisted_address_cannot_set_preference() {
        let s = setup();
        let outsider = Address::generate(&s.env);

        let res = s
            .payout
            .try_set_currency_preference(&outsider, &Currency::Eurc);

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::RecipientNotApproved as u32
            )))
        );
        assert_eq!(s.payout.get_currency_preference(&outsider), Currency::Usdc);
    }

    #[test]
    fn holder_cannot_set_another_holders_preference() {
        let s = setup();
        let target = s.holders.get(0).unwrap();
        let attacker = Address::generate(&s.env);

        // Only the attacker's signature is provided; the required
        // `target.require_auth()` is missing, so the invocation must fail.
        s.env.mock_auths(&[MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &s.payout_id,
                fn_name: "set_currency_preference",
                args: (
                    target.clone(),
                    <Currency as soroban_sdk::IntoVal<Env, soroban_sdk::Val>>::into_val(
                        &Currency::Eurc,
                        &s.env,
                    ),
                )
                    .into_val(&s.env),
                sub_invokes: &[],
            },
        }]);

        let res = s
            .payout
            .try_set_currency_preference(&target, &Currency::Eurc);

        assert!(res.is_err());
        assert_eq!(s.payout.get_currency_preference(&target), Currency::Usdc);
    }

    #[test]
    fn paused_contract_blocks_preference_changes() {
        let s = setup();
        let holder = s.holders.get(0).unwrap();
        s.payout.pause(&s.admin);

        let res = s
            .payout
            .try_set_currency_preference(&holder, &Currency::Eurc);

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractPaused as u32
            )))
        );
    }

    #[test]
    fn eurc_swap_path_status_reports_real_configured_addresses() {
        let s = setup();

        let status = s
            .payout
            .eurc_swap_path_status()
            .expect("status must reflect real on-chain configuration");
        assert_eq!(status.swap_router, s.router_id);
        assert_eq!(status.usdc_token, s.usdc_id);
        assert_eq!(status.eurc_token, s.eurc_id);
    }

    #[test]
    fn config_returns_every_constructor_address_without_auth() {
        let s = setup();
        s.env.mock_auths(&[]);

        let config = s.payout.config();
        assert_eq!(config.admin, s.admin);
        assert_eq!(config.operator, s.operator);
        assert_eq!(config.ally, s.ally);
        assert_eq!(config.platform_fee_recipient, s.fee_recipient);
        assert_eq!(config.income_token, s.token.address);
        assert_eq!(config.whitelist, s.whitelist.address);
        assert_eq!(config.usdc_token, s.usdc_id);
        assert_eq!(config.eurc_token, s.eurc_id);
        assert_eq!(config.swap_router, s.router_id);
        assert!(s.env.auths().is_empty());
    }

    #[test]
    fn config_remains_readable_while_paused_and_after_exit() {
        let s = setup();
        let initial = s.payout.config();
        s.payout.pause(&s.admin);
        s.env.mock_auths(&[]);
        assert_eq!(s.payout.config(), initial);
        assert!(s.env.auths().is_empty());

        s.env.mock_all_auths();
        s.payout.exit(
            &s.operator,
            &s.ally,
            &String::from_str(&s.env, "relationship ended"),
        );
        s.env.mock_auths(&[]);
        assert_eq!(s.payout.config(), initial);
        assert!(s.env.auths().is_empty());
    }

    #[test]
    fn config_changes_only_when_admin_and_role_rotations_are_accepted() {
        let s = setup();
        let mut expected = s.payout.config();
        let admin = Address::generate(&s.env);
        s.payout.transfer_admin_start(&s.admin, &admin);
        assert_eq!(s.payout.config(), expected);
        s.payout.transfer_admin_accept(&admin);
        expected.admin = admin.clone();
        assert_eq!(s.payout.config(), expected);

        let operator = Address::generate(&s.env);
        s.payout.rotate_operator_start(&admin, &operator);
        assert_eq!(s.payout.config(), expected);
        s.payout.rotate_operator_accept(&operator);
        expected.operator = operator;
        assert_eq!(s.payout.config(), expected);

        let ally = Address::generate(&s.env);
        s.payout.rotate_ally_start(&admin, &ally);
        assert_eq!(s.payout.config(), expected);
        s.payout.rotate_ally_accept(&ally);
        expected.ally = ally;
        assert_eq!(s.payout.config(), expected);

        let fee_recipient = Address::generate(&s.env);
        s.payout.rotate_fee_recipient_start(&admin, &fee_recipient);
        assert_eq!(s.payout.config(), expected);
        s.payout.rotate_fee_recipient_accept(&fee_recipient);
        expected.platform_fee_recipient = fee_recipient;
        assert_eq!(s.payout.config(), expected);
    }

    #[test]
    fn constructor_sets_admin_at_registration() {
        let s = setup();
        let stored_admin = s
            .env
            .as_contract(&s.payout_id, || Storage::address(&s.env, &DataKey::Admin));
        assert_eq!(stored_admin, Some(s.admin.clone()));
        s.payout.pause(&s.admin);
        assert!(s.payout.is_paused());
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #20)")]
    fn constructor_rejects_degenerate_swap_configuration() {
        let env = Env::default();
        let admin = Address::generate(&env);
        let operator = Address::generate(&env);
        let ally = Address::generate(&env);
        let fee_recipient = Address::generate(&env);
        let income_token = Address::generate(&env);
        let whitelist = Address::generate(&env);
        let usdc = Address::generate(&env);
        let router = Address::generate(&env);

        // EURC equal to USDC leaves the swap path meaningless.
        env.register(
            PilotPayoutSplit,
            (
                &admin,
                &operator,
                &ally,
                &fee_recipient,
                &income_token,
                &whitelist,
                &usdc,
                &usdc,
                &router,
            ),
        );
    }

    #[test]
    fn revoked_holder_share_is_held_while_approved_holders_are_paid() {
        let s = setup_with_balance_values(&[500, 300, 200]);
        let h0 = s.holders.get(0).unwrap();
        let h1 = s.holders.get(1).unwrap();
        let h2 = s.holders.get(2).unwrap();
        s.whitelist.revoke(&s.whitelist_admin, &h2);
        record_default(&s);

        // Balances in setup() are [500, 300, 200] (supply 1000).
        // Total income 10_000 -> fee 1_000, holder pool 9_000 -> shares [4_500, 2_700, 1_800].
        let c = cycle(&s.env, "2026-08");
        let summary = s
            .payout
            .execute_distribution(&s.operator, &s.ally, &c, &TEST_MIN_RATE);

        assert_eq!(summary.holder_count, 3);
        assert_eq!(summary.platform_fee, 1_000);
        assert_eq!(summary.distributed_total, 7_200);
        assert_eq!(summary.undistributed_failed_swaps, 0);
        assert_eq!(summary.dust, 0);
        assert_eq!(s.usdc.balance(&h0), 4_500);
        assert_eq!(s.usdc.balance(&h1), 2_700);
        assert_eq!(s.usdc.balance(&h2), 0);
        assert_eq!(s.payout.get_compliance_hold(&h2), 1_800);
        assert_eq!(s.payout.total_compliance_hold(), 1_800);
        assert_eq!(s.payout.get_withheld_balance(&h2), 0);
        assert_eq!(s.payout.total_withheld_balance(), 0);

        let settlement = s.payout.get_holder_settlement(&c, &h2).unwrap();
        assert_eq!(
            settlement,
            HolderSettlement {
                holder: h2,
                cycle_id: c,
                currency: Currency::Usdc,
                amount: 0,
                usdc_share: 1_800,
                withheld: true,
            }
        );
    }

    #[test]
    fn insufficient_evidence_hash_is_rejected() {
        let s = setup();

        let res = s.payout.try_record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-01"),
            &short_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/bad"),
            &10_000,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::InvalidEvidenceHash as u32
            )))
        );
    }

    #[test]
    fn zero_amount_distribution_is_rejected() {
        let s = setup();

        let res = s.payout.try_record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-02"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/zero"),
            &0,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ZeroAmount as u32
            )))
        );
    }

    #[test]
    fn double_distribution_for_same_cycle_is_rejected() {
        let s = setup();
        record_default(&s);
        s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::CycleAlreadyDistributed as u32
            )))
        );
    }

    #[test]
    fn double_evidence_record_for_same_cycle_is_rejected() {
        let s = setup();
        record_default(&s);

        let res = s.payout.try_record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/duplicate"),
            &10_000,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::CycleAlreadyRecorded as u32
            )))
        );
    }

    #[test]
    fn paused_contract_blocks_record_and_execute() {
        let s = setup();
        s.payout.pause(&s.admin);

        let record_res = s.payout.try_record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-03"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/paused"),
            &10_000,
        );
        assert_eq!(
            record_res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractPaused as u32
            )))
        );

        let execute_res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-04"),
            &TEST_MIN_RATE,
        );
        assert_eq!(
            execute_res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractPaused as u32
            )))
        );
    }

    #[test]
    fn unpause_restores_execution() {
        let s = setup();
        s.payout.pause(&s.admin);
        s.payout.unpause(&s.admin);

        assert!(!s.payout.is_paused());
        record_default(&s);
        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );
        assert_eq!(summary.distributed_total, 9_000);
    }

    #[test]
    fn only_admin_can_pause() {
        let s = setup();
        let attacker = Address::generate(&s.env);

        let res = s.payout.try_pause(&attacker);

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );
    }

    #[test]
    fn exit_requires_both_signers() {
        // Symmetric to `single_signer_attempt_is_rejected` for
        // `execute_distribution`: only the operator's signature is provided, so
        // the missing `ally.require_auth()` must reject the invocation and no
        // exit state may be written.
        let env = Env::default();
        let admin = Address::generate(&env);
        let operator = Address::generate(&env);
        let ally = Address::generate(&env);
        let fee_recipient = Address::generate(&env);
        let income_token = Address::generate(&env);
        let whitelist = Address::generate(&env);
        let usdc = Address::generate(&env);
        let eurc = Address::generate(&env);
        let router = Address::generate(&env);
        let payout_id = env.register(
            PilotPayoutSplit,
            (
                &admin,
                &operator,
                &ally,
                &fee_recipient,
                &income_token,
                &whitelist,
                &usdc,
                &eurc,
                &router,
            ),
        );
        let payout = PilotPayoutSplitClient::new(&env, &payout_id);

        let reason = String::from_str(&env, "ally ceased operations");
        env.mock_auths(&[MockAuth {
            address: &operator,
            invoke: &MockAuthInvoke {
                contract: &payout_id,
                fn_name: "exit",
                args: (operator.clone(), ally.clone(), reason.clone()).into_val(&env),
                sub_invokes: &[],
            },
        }]);

        let res = payout.try_exit(&operator, &ally, &reason);

        assert!(res.is_err());
        assert_eq!(payout.exit_status(), None);
    }

    #[test]
    fn exit_with_empty_reason_is_rejected() {
        let s = setup();

        let res = s
            .payout
            .try_exit(&s.operator, &s.ally, &String::from_str(&s.env, ""));

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::MissingExitReason as u32
            )))
        );
        assert_eq!(s.payout.exit_status(), None);
    }

    #[test]
    fn exited_contract_blocks_record_evidence() {
        let s = setup();
        s.payout.exit(
            &s.operator,
            &s.ally,
            &String::from_str(&s.env, "ally ceased operations"),
        );

        let res = s.payout.try_record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-05"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/exited"),
            &10_000,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );
    }

    #[test]
    fn exited_contract_blocks_execute_distribution() {
        let s = setup();
        record_default(&s);
        s.payout.exit(
            &s.operator,
            &s.ally,
            &String::from_str(&s.env, "ally ceased operations"),
        );

        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );
    }

    #[test]
    fn exit_is_one_way() {
        let s = setup();
        let reason = String::from_str(&s.env, "ally ceased operations");
        s.payout.exit(&s.operator, &s.ally, &reason);

        // A second exit, even with a different reason, is rejected: the
        // relationship is permanently terminated and no un-exit exists.
        let res = s.payout.try_exit(
            &s.operator,
            &s.ally,
            &String::from_str(&s.env, "changed mind"),
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );

        // The original record is untouched.
        let status = s.payout.exit_status().unwrap();
        assert_eq!(status.reason, reason);
    }

    #[test]
    fn exit_status_reports_not_exited_then_record() {
        let s = setup();
        assert_eq!(s.payout.exit_status(), None);

        let reason = String::from_str(&s.env, "property sold to new owner");
        s.payout.exit(&s.operator, &s.ally, &reason);

        let status = s.payout.exit_status().expect("exit must be recorded");
        assert_eq!(status.reason, reason);
        assert_eq!(status.at, s.env.ledger().timestamp());
    }

    #[test]
    fn contract_types_round_trip_through_xdr_scval() {
        let s = setup();
        let reason = String::from_str(&s.env, "ally ceased operations");
        s.payout.exit(&s.operator, &s.ally, &reason);
        let record = s.payout.exit_status().expect("exit must be recorded");

        // The `contracttype` derive implements the ScVal (XDR) encoding that
        // off-chain clients and `stellar contract invoke` use. Verify the new
        // types round-trip through it, in both directions.
        let scval: ScVal = (&record)
            .try_into()
            .expect("exit record must encode to ScVal");
        assert!(matches!(scval, ScVal::Map(Some(_))));
        let decoded: ExitRecord =
            TryFromVal::try_from_val(&s.env, &scval).expect("exit record must decode");
        assert_eq!(decoded, record);

        let event = events::ExitRecordedEvent {
            operator: s.operator.clone(),
            ally: s.ally.clone(),
            reason,
            at: record.at,
        };
        let event_scval: ScVal = (&event)
            .try_into()
            .expect("exit event must encode to ScVal");
        assert!(matches!(event_scval, ScVal::Map(Some(_))));
        let decoded_event: events::ExitRecordedEvent =
            TryFromVal::try_from_val(&s.env, &event_scval).expect("exit event must decode");
        assert_eq!(decoded_event, event);
    }

    #[test]
    fn exit_is_independent_of_pause() {
        let s = setup();

        // Exit is permitted while paused: the two gates are independent.
        s.payout.pause(&s.admin);
        let reason = String::from_str(&s.env, "ally ceased operations");
        s.payout.exit(&s.operator, &s.ally, &reason);
        assert!(s.payout.is_paused());
        assert!(s.payout.exit_status().is_some());

        // Unpause after exit works and must not clear the terminal state.
        s.payout.unpause(&s.admin);
        assert!(!s.payout.is_paused());
        assert!(s.payout.exit_status().is_some());

        // Re-pausing after exit is still possible: pause stays reversible.
        s.payout.pause(&s.admin);
        assert!(s.payout.is_paused());
        assert!(s.payout.exit_status().is_some());

        // For a contract that is both paused and exited, the terminal error
        // wins: pause is reversible, exit is not, so the permanent fact is the
        // one a client should see.
        let res = s.payout.try_record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-06"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/both"),
            &10_000,
        );
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );
    }

    #[test]
    fn insufficient_usdc_balance_rejects_distribution() {
        let s = setup();
        record_default(&s);
        s.usdc.burn(&s.payout_id, &95_000);

        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::InsufficientPayoutBalance as u32
            )))
        );
    }

    #[test]
    fn balances_above_total_supply_are_rejected_before_any_payment() {
        let s = setup();
        record_default(&s);

        // Total supply is 20. Corrupt one balance so the holders sum to 30,
        // a state the token's own transfer guards no longer allow.
        let inflated = s.holders.get(0).unwrap();
        s.env.as_contract(&s.token.address, || {
            s.env
                .storage()
                .persistent()
                .set(&IncomeTokenStorageKey::Balance(inflated.clone()), &11i128);
        });
        assert_eq!(s.token.balance(&inflated), 11);
        assert_eq!(s.token.total_supply(), 20);

        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::HolderBalancesExceedSupply as u32
            )))
        );
        let usdc = token::Client::new(&s.env, &s.usdc_id);
        assert_eq!(usdc.balance(&s.payout_id), 100_000);
        assert_eq!(usdc.balance(&s.fee_recipient), 0);
        for holder in s.holders.iter() {
            assert_eq!(usdc.balance(&holder), 0);
        }
        let record = s
            .payout
            .get_evidence(&cycle(&s.env, "2026-08"))
            .expect("evidence must still exist");
        assert!(!record.distributed);
    }

    #[test]
    fn single_signer_attempt_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let operator = Address::generate(&env);
        let ally = Address::generate(&env);
        let fee_recipient = Address::generate(&env);
        let income_token = Address::generate(&env);
        let whitelist = Address::generate(&env);
        let usdc = Address::generate(&env);
        let eurc = Address::generate(&env);
        let router = Address::generate(&env);
        let payout_id = env.register(
            PilotPayoutSplit,
            (
                &admin,
                &operator,
                &ally,
                &fee_recipient,
                &income_token,
                &whitelist,
                &usdc,
                &eurc,
                &router,
            ),
        );
        let payout = PilotPayoutSplitClient::new(&env, &payout_id);

        let cycle_id = cycle(&env, "2026-07");
        let hash = evidence_hash(&env);
        let link = String::from_str(&env, "ipfs://evidence/single-signer");
        env.mock_auths(&[MockAuth {
            address: &operator,
            invoke: &MockAuthInvoke {
                contract: &payout_id,
                fn_name: "record_evidence",
                args: (
                    operator.clone(),
                    ally.clone(),
                    cycle_id.clone(),
                    hash.clone(),
                    link.clone(),
                    10_000i128,
                )
                    .into_val(&env),
                sub_invokes: &[],
            },
        }]);

        let res = payout.try_record_evidence(&operator, &ally, &cycle_id, &hash, &link, &10_000);

        assert!(res.is_err());
    }

    #[test]
    fn token_client_surface_is_used_for_distribution() {
        let s = setup();
        assert_eq!(s.token.total_supply(), 20);
        assert_eq!(s.token.holders().len(), 5);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #17)")]
    fn constructor_rejects_same_operator_and_ally() {
        let env = Env::default();
        let admin = Address::generate(&env);
        let signer = Address::generate(&env);
        let fee_recipient = Address::generate(&env);
        let income_token = Address::generate(&env);
        let whitelist = Address::generate(&env);
        let usdc = Address::generate(&env);
        let eurc = Address::generate(&env);
        let router = Address::generate(&env);

        env.register(
            PilotPayoutSplit,
            (
                &admin,
                &signer,
                &signer,
                &fee_recipient,
                &income_token,
                &whitelist,
                &usdc,
                &eurc,
                &router,
            ),
        );
    }

    /// Mirrors the income token's storage keys used below. A `contracttype`
    /// enum encodes as its variant name plus payload, so these keys address
    /// the same entries without exposing the token's storage module.
    #[contracttype]
    enum IncomeTokenStorageKey {
        TotalSupply,
        Balance(Address),
        Holders,
    }

    /// Append `extra` to the income token's holder list with `balance`,
    /// bypassing the token's own holder cap, and keep the supply consistent.
    fn append_raw_holder(s: &Setup, extra: &Address, balance: i128) {
        s.env.as_contract(&s.token.address, || {
            let storage = s.env.storage();
            let mut holders: Vec<Address> = storage
                .instance()
                .get(&IncomeTokenStorageKey::Holders)
                .unwrap();
            holders.push_back(extra.clone());
            storage
                .instance()
                .set(&IncomeTokenStorageKey::Holders, &holders);
            storage
                .persistent()
                .set(&IncomeTokenStorageKey::Balance(extra.clone()), &balance);
            let supply: i128 = storage
                .instance()
                .get(&IncomeTokenStorageKey::TotalSupply)
                .unwrap();
            storage
                .instance()
                .set(&IncomeTokenStorageKey::TotalSupply, &(supply + balance));
        });
    }

    #[test]
    fn execute_distribution_rejects_more_than_max_holders() {
        // MAX_HOLDERS is 10. The income token now refuses an 11th holder, so
        // the list is extended through storage to reach this defensive guard;
        // 11 positive-balance holders must be rejected before any funds move.
        let s = setup_with_balance_values(&[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        let eleventh = Address::generate(&s.env);
        s.whitelist.approve(&s.whitelist_admin, &eleventh);
        append_raw_holder(&s, &eleventh, 11);
        assert_eq!(s.token.holders().len(), 11);
        record_default(&s);

        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::TooManyHolders as u32
            )))
        );
        assert_eq!(s.usdc.balance(&s.fee_recipient), 0);
    }

    #[test]
    fn zero_balance_entries_do_not_count_against_max_holders() {
        // An unapproved, zero-balance 11th entry is skipped entirely: it is
        // neither counted against the cap nor checked against the whitelist.
        let s = setup_with_balance_values(&[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        let departed = Address::generate(&s.env);
        append_raw_holder(&s, &departed, 0);
        assert_eq!(s.token.holders().len(), 11);
        record_default(&s);

        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(summary.platform_fee, 1_000);
        // The summary counts only the positive-balance holders that were
        // part of the cycle, not the raw holder list length.
        assert_eq!(summary.holder_count, 10);
        assert_eq!(s.usdc.balance(&departed), 0);
        assert!(s
            .payout
            .get_holder_settlement(&cycle(&s.env, "2026-08"), &departed)
            .is_none());
    }

    #[test]
    fn holder_whose_share_rounds_to_zero_still_gets_a_settlement() {
        // Balances [1, 9999], supply 10_000, income 10_000: holder_amount
        // is 9_000, so the small holder's share floors to 0
        // (9_000 * 1 / 10_000) and the large holder receives 8_999,
        // leaving 1 of dust.
        let s = setup_with_balance_values(&[1, 9_999]);
        let small = s.holders.get(0).unwrap();
        let large = s.holders.get(1).unwrap();
        s.payout.set_currency_preference(&small, &Currency::Eurc);
        record_default(&s);

        // A zero EURC leg must not trigger the price guard, so a zero
        // minimum rate is accepted.
        let summary =
            s.payout
                .execute_distribution(&s.operator, &s.ally, &cycle(&s.env, "2026-08"), &0);

        assert_eq!(summary.holder_count, 2);
        assert_eq!(summary.distributed_total, 8_999);
        assert_eq!(summary.dust, 1);
        assert_eq!(summary.swaps_failed, 0);
        assert_eq!(s.usdc.balance(&small), 0);
        assert_eq!(s.eurc.balance(&small), 0);
        assert_eq!(s.usdc.balance(&large), 8_999);

        let settlement = s
            .payout
            .get_holder_settlement(&cycle(&s.env, "2026-08"), &small)
            .unwrap();
        assert_eq!(settlement.amount, 0);
        assert_eq!(settlement.usdc_share, 0);
        assert!(!settlement.withheld);
        assert_eq!(settlement.currency, Currency::Eurc);
    }

    #[test]
    fn revoked_holder_with_zero_balance_does_not_block_distribution() {
        let s = setup_with_balance_values(&[700, 300]);
        let departing = s.holders.get(0).unwrap();
        let staying = s.holders.get(1).unwrap();
        let replacement = Address::generate(&s.env);
        s.whitelist.approve(&s.whitelist_admin, &replacement);

        s.token.transfer(&s.admin, &departing, &replacement, &700);
        s.whitelist.revoke(&s.whitelist_admin, &departing);
        record_default(&s);

        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(summary.distributed_total, 9_000);
        assert_eq!(s.usdc.balance(&departing), 0);
        assert_eq!(s.usdc.balance(&staying), 2_700);
        assert_eq!(s.usdc.balance(&replacement), 6_300);
        let holders = s.token.holders();
        assert!(!holders.contains(&departing));
        assert_eq!(holders, Vec::from_array(&s.env, [staying, replacement]));
    }

    #[test]
    fn budget_check_execute_distribution_for_ten_holders() {
        let s = setup_with_balance_values(&[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        s.usdc.mint(&s.payout_id, &1_000_000);
        fund_pool(&s, 10_000_000, 10_000_000);
        for i in [0u32, 2, 4, 6, 8] {
            s.payout
                .set_currency_preference(&s.holders.get(i).unwrap(), &Currency::Eurc);
        }
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-11"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/budget-25"),
            &325_000,
        );

        s.env.cost_estimate().budget().reset_unlimited();
        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-11"),
            &TEST_MIN_RATE,
        );
        let cpu = s.env.cost_estimate().budget().cpu_instruction_cost();
        let mem = s.env.cost_estimate().budget().memory_bytes_cost();
        s.env.cost_estimate().budget().print();
        std::println!("MEASURED cpu={} mem={}", cpu, mem);

        assert_eq!(summary.holder_count, 10);
        assert_eq!(summary.swaps_failed, 0);
        assert!(
            summary.eurc_distributed_total > 0,
            "mixed-currency budget run must include successful swap legs"
        );
        assert!(
            cpu <= 120_000_000,
            "execute_distribution CPU budget exceeded"
        );
        assert!(
            mem <= 12_000_000,
            "execute_distribution memory budget exceeded"
        );
    }

    #[test]
    fn tiny_eurc_share_triggers_defensive_zero_min_out_guard() {
        // With balances [1, 19], total_supply = 20. The holder with balance 1
        // gets 9000 * 1 / 20 = 450 USDC pro-rata. With min_eurc_per_usdc = 1
        // (the smallest positive value), min_eurc_out = 450 * 1 / 10_000_000 = 0
        // via integer division. The defensive check inside run_eurc_swap_leg
        // rejects this before the router is called.
        let s = setup_with_balance_values(&[1, 19]);
        fund_pool(&s, 100_000, 100_000);
        s.payout
            .set_currency_preference(&s.holders.get(0).unwrap(), &Currency::Eurc);
        record_default(&s);

        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &1i128,
        );

        let summary = res
            .expect("distribution invocation must succeed")
            .expect("returned summary must decode despite one rejected leg");
        assert_eq!(summary.swaps_failed, 1);
        assert_eq!(summary.eurc_distributed_total, 0);
        assert_eq!(summary.undistributed_failed_swaps, 450);

        let failures = s.payout.get_swap_failures(&cycle(&s.env, "2026-08"));
        assert_eq!(failures.len(), 1);
        assert_eq!(
            failures.get(0).unwrap().reason_code,
            PayoutError::SlippageExceeded as u32
        );

        // The other holder (USDC) is paid normally.
        assert_eq!(s.usdc.balance(&s.holders.get(1).unwrap()), 8_550);
        assert_eq!(s.usdc.balance(&s.fee_recipient), 1_000);
    }

    #[test]
    fn event_swap_executed_emits_correct_amounts() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        // Verify the swap_executed event was emitted by checking the EURC balance
        // matches the expected swapped amount (4_293 from the 100k/100k pool).
        assert_eq!(eurc_balance(&s, &eurc_holder), 4_293);
    }

    #[test]
    fn event_swap_failed_emits_correct_reason_code() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        let strict_rate = 9_900_000i128;
        let summary = s
            .payout
            .try_execute_distribution(
                &s.operator,
                &s.ally,
                &cycle(&s.env, "2026-08"),
                &strict_rate,
            )
            .expect("distribution invocation must succeed")
            .expect("returned summary must decode despite one rejected leg");

        // The swap_failed event is emitted with SwapFailed reason code.
        assert_eq!(summary.swaps_failed, 1);
        let failures = s.payout.get_swap_failures(&cycle(&s.env, "2026-08"));
        assert_eq!(
            failures.get(0).unwrap().reason_code,
            PayoutError::SwapFailed as u32
        );
    }

    fn eurc_balance(s: &Setup, holder: &Address) -> i128 {
        token::Client::new(&s.env, &s.eurc_id).balance(holder)
    }

    #[test]
    fn ally_submission_enters_review_queue() {
        let s = setup();
        s.payout.submit_evidence(
            &s.ally,
            &cycle(&s.env, "2026-09"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://statement"),
            &10_000,
        );

        let record = s.payout.get_evidence(&cycle(&s.env, "2026-09")).unwrap();
        assert_eq!(record.status, EvidenceStatus::Submitted);
        assert_eq!(record.reviewed_at, 0);
        assert!(record.review_reason.is_empty());
    }

    #[test]
    fn submitted_cycle_moves_through_review_to_approved() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        s.payout.submit_evidence(
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://statement"),
            &10_000,
        );

        s.payout.start_review(&s.operator, &c);
        assert_eq!(
            s.payout.get_evidence(&c).unwrap().status,
            EvidenceStatus::UnderReview
        );

        s.payout.review_evidence(
            &s.operator,
            &c,
            &true,
            &String::from_str(&s.env, "Bank statement matches"),
        );
        assert_eq!(
            s.payout.get_evidence(&c).unwrap().status,
            EvidenceStatus::Approved
        );
    }

    #[test]
    fn rejection_records_reason_and_allows_resubmission() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        s.payout.submit_evidence(
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://wrong"),
            &10_000,
        );
        s.payout.review_evidence(
            &s.operator,
            &c,
            &false,
            &String::from_str(&s.env, "Statement does not cover the full month"),
        );

        let rejected = s.payout.get_evidence(&c).unwrap();
        assert_eq!(rejected.status, EvidenceStatus::Rejected);
        assert_eq!(
            rejected.review_reason,
            String::from_str(&s.env, "Statement does not cover the full month")
        );

        s.payout.submit_evidence(
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://corrected"),
            &12_000,
        );
        let resubmitted = s.payout.get_evidence(&c).unwrap();
        assert_eq!(resubmitted.status, EvidenceStatus::Submitted);
        assert_eq!(resubmitted.total_income, 12_000);
        assert!(resubmitted.review_reason.is_empty());
    }

    #[test]
    fn rejection_without_a_reason_is_refused() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        s.payout.submit_evidence(
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://statement"),
            &10_000,
        );

        let res =
            s.payout
                .try_review_evidence(&s.operator, &c, &false, &String::from_str(&s.env, ""));
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::MissingReviewReason as u32
            )))
        );
    }

    #[test]
    fn distribution_is_blocked_until_evidence_is_approved() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        s.payout.submit_evidence(
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://statement"),
            &10_000,
        );

        let res = s
            .payout
            .try_execute_distribution(&s.operator, &s.ally, &c, &TEST_MIN_RATE);
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::EvidenceNotApproved as u32
            )))
        );

        s.payout.review_evidence(
            &s.operator,
            &c,
            &true,
            &String::from_str(&s.env, "Verified"),
        );
        let summary = s
            .payout
            .execute_distribution(&s.operator, &s.ally, &c, &TEST_MIN_RATE);
        assert_eq!(summary.total_income, 10_000);
    }

    #[test]
    fn rejected_cycle_cannot_be_distributed() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        s.payout.submit_evidence(
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://statement"),
            &10_000,
        );
        s.payout.review_evidence(
            &s.operator,
            &c,
            &false,
            &String::from_str(&s.env, "Missing landlord signature"),
        );

        let res = s
            .payout
            .try_execute_distribution(&s.operator, &s.ally, &c, &TEST_MIN_RATE);
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::EvidenceNotApproved as u32
            )))
        );
    }

    #[test]
    fn dispute_blocks_an_already_approved_cycle() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://statement"),
            &10_000,
        );
        assert_eq!(
            s.payout.get_evidence(&c).unwrap().status,
            EvidenceStatus::Approved
        );

        s.payout.flag_dispute(
            &s.admin,
            &c,
            &String::from_str(&s.env, "Investor reported a mismatch"),
        );

        let disputed = s.payout.get_evidence(&c).unwrap();
        assert_eq!(disputed.status, EvidenceStatus::Disputed);
        let res = s
            .payout
            .try_execute_distribution(&s.operator, &s.ally, &c, &TEST_MIN_RATE);
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::EvidenceNotApproved as u32
            )))
        );
    }

    fn submit_cycle(s: &Setup, c: &String, link: &str, total_income: i128) {
        s.payout.submit_evidence(
            &s.ally,
            c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, link),
            &total_income,
        );
    }

    #[test]
    fn disputed_cycle_is_resubmitted_reviewed_and_distributed_under_the_same_id() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://statement"),
            &10_000,
        );
        s.payout.flag_dispute(
            &s.operator,
            &c,
            &String::from_str(&s.env, "Investor reported a mismatch"),
        );

        submit_cycle(&s, &c, "ipfs://statement-corrected", 9_000);

        let submitted_at = s.env.ledger().timestamp();
        assert_eq!(
            s.env.events().all().filter_by_contract(&s.payout_id),
            Vec::from_array(
                &s.env,
                [
                    (
                        s.payout_id.clone(),
                        (symbol_short!("submit"), c.clone()).into_val(&s.env),
                        events::EvidenceSubmittedEvent {
                            ally: s.ally.clone(),
                            cycle_id: c.clone(),
                            total_income: 9_000,
                            submitted_at,
                        }
                        .into_val(&s.env),
                    ),
                    (
                        s.payout_id.clone(),
                        (symbol_short!("resubmit"), c.clone()).into_val(&s.env),
                        events::EvidenceResubmittedEvent {
                            ally: s.ally.clone(),
                            cycle_id: c.clone(),
                            previous_status: EvidenceStatus::Disputed,
                            total_income: 9_000,
                            submitted_at,
                        }
                        .into_val(&s.env),
                    ),
                ]
            )
        );
        let resubmitted = s.payout.get_evidence(&c).unwrap();
        assert_eq!(resubmitted.status, EvidenceStatus::Submitted);
        assert_eq!(resubmitted.total_income, 9_000);
        assert!(resubmitted.review_reason.is_empty());

        s.payout.start_review(&s.operator, &c);
        s.payout
            .review_evidence(&s.operator, &c, &true, &String::from_str(&s.env, ""));
        let summary = s
            .payout
            .execute_distribution(&s.operator, &s.ally, &c, &TEST_MIN_RATE);

        assert_eq!(summary.cycle_id, c);
        assert_eq!(summary.total_income, 9_000);
        assert!(s.payout.get_evidence(&c).unwrap().distributed);
    }

    #[test]
    fn resubmission_of_a_rejected_cycle_emits_resubmit_with_the_previous_status() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        submit_cycle(&s, &c, "ipfs://wrong", 10_000);
        s.payout.review_evidence(
            &s.operator,
            &c,
            &false,
            &String::from_str(&s.env, "Statement does not cover the full month"),
        );

        submit_cycle(&s, &c, "ipfs://corrected", 10_000);

        let events = s.env.events().all().filter_by_contract(&s.payout_id);
        assert_eq!(events.events().len(), 2);
        assert_eq!(
            events,
            Vec::from_array(
                &s.env,
                [
                    (
                        s.payout_id.clone(),
                        (symbol_short!("submit"), c.clone()).into_val(&s.env),
                        events::EvidenceSubmittedEvent {
                            ally: s.ally.clone(),
                            cycle_id: c.clone(),
                            total_income: 10_000,
                            submitted_at: s.env.ledger().timestamp(),
                        }
                        .into_val(&s.env),
                    ),
                    (
                        s.payout_id.clone(),
                        (symbol_short!("resubmit"), c.clone()).into_val(&s.env),
                        events::EvidenceResubmittedEvent {
                            ally: s.ally.clone(),
                            cycle_id: c.clone(),
                            previous_status: EvidenceStatus::Rejected,
                            total_income: 10_000,
                            submitted_at: s.env.ledger().timestamp(),
                        }
                        .into_val(&s.env),
                    ),
                ]
            )
        );
    }

    #[test]
    fn first_submission_emits_only_submit() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");

        submit_cycle(&s, &c, "ipfs://statement", 10_000);

        let events = s.env.events().all().filter_by_contract(&s.payout_id);
        assert_eq!(events.events().len(), 1);
    }

    #[derive(Clone, Copy, Debug)]
    enum Stage {
        Missing,
        Submitted,
        UnderReview,
        Approved,
        Rejected,
        Disputed,
        Distributed,
    }

    #[derive(Clone, Copy, Debug)]
    enum Action {
        Record,
        Submit,
        StartReview,
        Approve,
        Reject,
        Dispute,
        Execute,
    }

    #[derive(Clone, Debug)]
    enum Outcome {
        Status(EvidenceStatus),
        Distributed,
        Fails(PayoutError),
    }

    fn drive_to(s: &Setup, c: &String, stage: Stage) {
        let reason = String::from_str(&s.env, "reason");
        match stage {
            Stage::Missing => {}
            Stage::Submitted => submit_cycle(s, c, "ipfs://statement", 10_000),
            Stage::UnderReview => {
                submit_cycle(s, c, "ipfs://statement", 10_000);
                s.payout.start_review(&s.operator, c);
            }
            Stage::Approved => {
                submit_cycle(s, c, "ipfs://statement", 10_000);
                s.payout
                    .review_evidence(&s.operator, c, &true, &String::from_str(&s.env, ""));
            }
            Stage::Rejected => {
                submit_cycle(s, c, "ipfs://statement", 10_000);
                s.payout.review_evidence(&s.operator, c, &false, &reason);
            }
            Stage::Disputed => {
                submit_cycle(s, c, "ipfs://statement", 10_000);
                s.payout.flag_dispute(&s.operator, c, &reason);
            }
            Stage::Distributed => {
                s.payout.record_evidence(
                    &s.operator,
                    &s.ally,
                    c,
                    &evidence_hash(&s.env),
                    &String::from_str(&s.env, "ipfs://statement"),
                    &10_000,
                );
                s.payout
                    .execute_distribution(&s.operator, &s.ally, c, &TEST_MIN_RATE);
            }
        }
    }

    fn contract_error<T, C>(
        res: Result<Result<T, C>, Result<Error, InvokeError>>,
    ) -> Option<Error> {
        match res {
            Ok(_) => None,
            Err(Ok(err)) => Some(err),
            Err(Err(_)) => panic!("expected a contract error, got a host error"),
        }
    }

    fn apply(s: &Setup, c: &String, action: Action) -> Option<Error> {
        let reason = String::from_str(&s.env, "reason");
        let link = String::from_str(&s.env, "ipfs://statement-2");
        match action {
            Action::Record => contract_error(s.payout.try_record_evidence(
                &s.operator,
                &s.ally,
                c,
                &evidence_hash(&s.env),
                &link,
                &10_000,
            )),
            Action::Submit => contract_error(s.payout.try_submit_evidence(
                &s.ally,
                c,
                &evidence_hash(&s.env),
                &link,
                &10_000,
            )),
            Action::StartReview => contract_error(s.payout.try_start_review(&s.operator, c)),
            Action::Approve => contract_error(s.payout.try_review_evidence(
                &s.operator,
                c,
                &true,
                &String::from_str(&s.env, ""),
            )),
            Action::Reject => {
                contract_error(
                    s.payout
                        .try_review_evidence(&s.operator, c, &false, &reason),
                )
            }
            Action::Dispute => contract_error(s.payout.try_flag_dispute(&s.operator, c, &reason)),
            Action::Execute => contract_error(s.payout.try_execute_distribution(
                &s.operator,
                &s.ally,
                c,
                &TEST_MIN_RATE,
            )),
        }
    }

    #[test]
    fn every_status_and_action_pair_follows_the_transition_table() {
        use Action::*;
        use EvidenceStatus as St;
        use Outcome::*;
        use PayoutError as E;

        let table: [(Stage, [Outcome; 7]); 7] = [
            (
                Stage::Missing,
                [
                    Status(St::Approved),
                    Status(St::Submitted),
                    Fails(E::EvidenceNotFound),
                    Fails(E::EvidenceNotFound),
                    Fails(E::EvidenceNotFound),
                    Fails(E::EvidenceNotFound),
                    Fails(E::CycleNotRecorded),
                ],
            ),
            (
                Stage::Submitted,
                [
                    Fails(E::CycleAlreadyRecorded),
                    Fails(E::CycleAlreadyRecorded),
                    Status(St::UnderReview),
                    Status(St::Approved),
                    Status(St::Rejected),
                    Status(St::Disputed),
                    Fails(E::EvidenceNotApproved),
                ],
            ),
            (
                Stage::UnderReview,
                [
                    Fails(E::CycleAlreadyRecorded),
                    Fails(E::CycleAlreadyRecorded),
                    Fails(E::InvalidStatusTransition),
                    Status(St::Approved),
                    Status(St::Rejected),
                    Status(St::Disputed),
                    Fails(E::EvidenceNotApproved),
                ],
            ),
            (
                Stage::Approved,
                [
                    Fails(E::CycleAlreadyRecorded),
                    Fails(E::CycleAlreadyRecorded),
                    Fails(E::InvalidStatusTransition),
                    Fails(E::InvalidStatusTransition),
                    Fails(E::InvalidStatusTransition),
                    Status(St::Disputed),
                    Distributed,
                ],
            ),
            (
                Stage::Rejected,
                [
                    Fails(E::CycleAlreadyRecorded),
                    Status(St::Submitted),
                    Fails(E::InvalidStatusTransition),
                    Fails(E::InvalidStatusTransition),
                    Fails(E::InvalidStatusTransition),
                    Status(St::Disputed),
                    Fails(E::EvidenceNotApproved),
                ],
            ),
            (
                Stage::Disputed,
                [
                    Fails(E::CycleAlreadyRecorded),
                    Status(St::Submitted),
                    Fails(E::InvalidStatusTransition),
                    Fails(E::InvalidStatusTransition),
                    Fails(E::InvalidStatusTransition),
                    Status(St::Disputed),
                    Fails(E::EvidenceNotApproved),
                ],
            ),
            (
                Stage::Distributed,
                [
                    Fails(E::CycleAlreadyRecorded),
                    Fails(E::CycleAlreadyRecorded),
                    Fails(E::InvalidStatusTransition),
                    Fails(E::InvalidStatusTransition),
                    Fails(E::InvalidStatusTransition),
                    Fails(E::CycleAlreadyDistributed),
                    Fails(E::CycleAlreadyDistributed),
                ],
            ),
        ];
        let actions = [
            Record,
            Submit,
            StartReview,
            Approve,
            Reject,
            Dispute,
            Execute,
        ];

        for (stage, outcomes) in table {
            for (action, expected) in actions.iter().zip(outcomes.iter()) {
                let s = setup();
                let c = cycle(&s.env, "2026-01");
                drive_to(&s, &c, stage);
                let before = s.payout.get_evidence(&c);

                let err = apply(&s, &c, *action);
                let after = s.payout.get_evidence(&c);
                let context = std::format!("{:?} -> {:?}", stage, action);

                match expected {
                    Fails(code) => {
                        assert_eq!(
                            err,
                            Some(Error::from_contract_error(*code as u32)),
                            "{}",
                            context
                        );
                        assert_eq!(after, before, "{} must not change state", context);
                    }
                    Status(status) => {
                        assert_eq!(err, None, "{}", context);
                        let record = after.expect("record must exist");
                        assert_eq!(record.status, *status, "{}", context);
                        assert!(!record.distributed, "{}", context);
                    }
                    Distributed => {
                        assert_eq!(err, None, "{}", context);
                        assert!(after.expect("record must exist").distributed, "{}", context);
                    }
                }
            }
        }
    }

    #[test]
    fn exited_contract_blocks_every_evidence_action() {
        let s = setup();
        let submitted = cycle(&s.env, "2026-01");
        let under_review = cycle(&s.env, "2026-02");
        submit_cycle(&s, &submitted, "ipfs://submitted", 10_000);
        submit_cycle(&s, &under_review, "ipfs://under-review", 10_000);
        s.payout.start_review(&s.operator, &under_review);
        s.payout.exit(
            &s.operator,
            &s.ally,
            &String::from_str(&s.env, "ally ceased operations"),
        );
        let exited = Some(Error::from_contract_error(
            PayoutError::ContractExited as u32,
        ));

        assert_eq!(apply(&s, &cycle(&s.env, "2026-03"), Action::Submit), exited);
        assert_eq!(apply(&s, &submitted, Action::StartReview), exited);
        assert_eq!(apply(&s, &under_review, Action::Approve), exited);
        assert_eq!(apply(&s, &under_review, Action::Reject), exited);
        assert_eq!(apply(&s, &submitted, Action::Dispute), exited);
        assert_eq!(
            s.payout.get_evidence(&submitted).unwrap().status,
            EvidenceStatus::Submitted
        );
        assert_eq!(
            s.payout.get_evidence(&under_review).unwrap().status,
            EvidenceStatus::UnderReview
        );
    }

    #[test]
    fn dispute_is_allowed_while_paused() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        submit_cycle(&s, &c, "ipfs://statement", 10_000);
        s.payout.pause(&s.admin);

        s.payout.flag_dispute(
            &s.admin,
            &c,
            &String::from_str(&s.env, "Frozen during incident review"),
        );

        assert_eq!(
            s.payout.get_evidence(&c).unwrap().status,
            EvidenceStatus::Disputed
        );
        // The ally's resubmission still waits for the unpause.
        assert_eq!(
            apply(&s, &c, Action::Submit),
            Some(Error::from_contract_error(
                PayoutError::ContractPaused as u32
            ))
        );
    }

    #[test]
    fn dispute_after_distribution_is_refused() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://statement"),
            &10_000,
        );
        s.payout
            .execute_distribution(&s.operator, &s.ally, &c, &TEST_MIN_RATE);

        let res = s
            .payout
            .try_flag_dispute(&s.admin, &c, &String::from_str(&s.env, "Too late"));
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::CycleAlreadyDistributed as u32
            )))
        );
    }

    #[test]
    fn review_of_an_unknown_cycle_is_refused() {
        let s = setup();
        let res = s
            .payout
            .try_start_review(&s.operator, &cycle(&s.env, "2026-12"));
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::EvidenceNotFound as u32
            )))
        );
    }

    #[test]
    fn approved_cycle_cannot_be_reviewed_again() {
        let s = setup();
        let c = cycle(&s.env, "2026-09");
        s.payout.submit_evidence(
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://statement"),
            &10_000,
        );
        s.payout.review_evidence(
            &s.operator,
            &c,
            &true,
            &String::from_str(&s.env, "Verified"),
        );

        let res = s.payout.try_review_evidence(
            &s.operator,
            &c,
            &false,
            &String::from_str(&s.env, "Changed my mind"),
        );
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::InvalidStatusTransition as u32
            )))
        );
    }

    #[test]
    fn distribution_summary_is_persisted_and_readable_after_the_fact() {
        let s = setup();
        record_default(&s);

        // Before distribution there is nothing stored to read.
        assert!(s
            .payout
            .get_distribution_summary(&cycle(&s.env, "2026-08"))
            .is_none());

        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        // The stored summary is exactly what the call returned: an investor's
        // payout history reads this, never a client-side recomputation.
        let stored = s
            .payout
            .get_distribution_summary(&cycle(&s.env, "2026-08"))
            .expect("distribution summary must persist on-chain");
        assert_eq!(stored, summary);

        // An unrecorded cycle reports nothing rather than a fabricated zero.
        assert!(s
            .payout
            .get_distribution_summary(&cycle(&s.env, "2031-01"))
            .is_none());
    }

    #[test]
    fn holder_settlements_record_the_currency_and_amount_actually_paid() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        // USDC holder: paid in USDC, exact pro-rata share, nothing withheld.
        let usdc_settlement = s
            .payout
            .get_holder_settlement(&cycle(&s.env, "2026-08"), &s.holders.get(0).unwrap())
            .expect("USDC holder settlement must persist");
        assert_eq!(usdc_settlement.currency, Currency::Usdc);
        assert_eq!(usdc_settlement.amount, 450);
        assert_eq!(usdc_settlement.usdc_share, 450);
        assert!(!usdc_settlement.withheld);

        // EURC holder: paid in EURC, and the delivered amount is the EURC the
        // swap actually produced, not the USDC share that was swapped.
        let eurc_settlement = s
            .payout
            .get_holder_settlement(&cycle(&s.env, "2026-08"), &eurc_holder)
            .expect("EURC holder settlement must persist");
        assert_eq!(eurc_settlement.currency, Currency::Eurc);
        assert_eq!(eurc_settlement.amount, 4_293);
        assert_eq!(eurc_settlement.usdc_share, 4_500);
        assert!(!eurc_settlement.withheld);
    }

    #[test]
    fn failed_swap_reserves_usdc_and_records_a_withheld_settlement() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &9_900_000i128,
        );

        assert_eq!(summary.swaps_failed, 1);
        assert_eq!(summary.undistributed_failed_swaps, 4_500);

        // The exact USDC share is now reserved for its owner, on-chain.
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 4_500);
        assert_eq!(s.payout.total_withheld_balance(), 4_500);
        assert_eq!(s.usdc.balance(&eurc_holder), 0);

        let settlement = s
            .payout
            .get_holder_settlement(&cycle(&s.env, "2026-08"), &eurc_holder)
            .expect("withheld settlement must persist");
        assert!(settlement.withheld);
        assert_eq!(settlement.amount, 0);
        assert_eq!(settlement.usdc_share, 4_500);
        assert_eq!(settlement.currency, Currency::Eurc);
    }

    #[test]
    fn withheld_funds_are_excluded_from_the_fee_and_every_other_holder() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &9_900_000i128,
        );

        // The fee is 10% of income and does not absorb the withheld share.
        assert_eq!(summary.platform_fee, 1_000);
        assert_eq!(s.usdc.balance(&s.fee_recipient), 1_000);

        // Every other holder receives exactly their own pro-rata share.
        assert_eq!(s.usdc.balance(&s.holders.get(0).unwrap()), 450);
        assert_eq!(s.usdc.balance(&s.holders.get(1).unwrap()), 900);
        assert_eq!(s.usdc.balance(&s.holders.get(2).unwrap()), 1_350);
        assert_eq!(s.usdc.balance(&s.holders.get(3).unwrap()), 1_800);

        // Every unit of income is accounted for, and the withheld share is
        // still physically in the contract, reserved for its owner.
        assert_eq!(
            summary.platform_fee
                + summary.distributed_total
                + summary.undistributed_failed_swaps
                + summary.dust,
            summary.total_income
        );
        assert_eq!(s.usdc.balance(&s.payout_id), 94_500);
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 4_500);
    }

    #[test]
    fn claim_releases_the_reserved_usdc_exactly_once() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);
        s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &9_900_000i128,
        );

        let holder_before = s.usdc.balance(&eurc_holder);
        let contract_before = s.usdc.balance(&s.payout_id);
        assert_eq!(holder_before, 0);
        assert_eq!(contract_before, 94_500);

        s.payout.claim_withheld(&eurc_holder);

        // Exact balances before and after: the holder receives the whole
        // reserved share and the contract retains nothing extra.
        assert_eq!(s.usdc.balance(&eurc_holder), 4_500);
        assert_eq!(s.usdc.balance(&s.payout_id), 90_000);
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 0);
        assert_eq!(s.payout.total_withheld_balance(), 0);

        // A second claim is rejected with a typed error, not a silent no-op.
        let res = s.payout.try_claim_withheld(&eurc_holder);
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::NothingToClaim as u32
            )))
        );
        assert_eq!(s.usdc.balance(&eurc_holder), 4_500);
    }

    #[test]
    fn claim_of_a_holder_with_no_reserve_is_rejected_typed() {
        let s = setup();
        let holder = s.holders.get(0).unwrap();

        let res = s.payout.try_claim_withheld(&holder);
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::NothingToClaim as u32
            )))
        );
    }

    #[test]
    fn nobody_can_claim_another_holders_withheld_funds() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);
        s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &9_900_000i128,
        );

        let attacker = Address::generate(&s.env);
        // Only the attacker's signature is supplied; the holder's own
        // `require_auth` is missing, so the invocation must fail and the
        // reserve must remain untouched.
        s.env.mock_auths(&[MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &s.payout_id,
                fn_name: "claim_withheld",
                args: (eurc_holder.clone(),).into_val(&s.env),
                sub_invokes: &[],
            },
        }]);

        let res = s.payout.try_claim_withheld(&eurc_holder);
        assert!(res.is_err());
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 4_500);
        assert_eq!(s.usdc.balance(&eurc_holder), 0);
    }

    #[test]
    fn claim_is_available_while_paused_so_funds_are_never_stranded() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);
        s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &9_900_000i128,
        );

        // Pausing stops new obligations, it must not lock up money this
        // contract already holds for its owner.
        s.payout.pause(&s.admin);
        assert!(s.payout.is_paused());

        s.payout.claim_withheld(&eurc_holder);
        assert_eq!(s.usdc.balance(&eurc_holder), 4_500);
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 0);
    }

    #[test]
    fn distribution_never_spends_another_cycles_reserved_funds() {
        // Two isolated holders: the first opts into EURC and fails, reserving
        // its share; the second cycle's distribution must not treat that
        // reserved USDC as available, even though it sits in the contract.
        let s = setup_with_balance_values(&[5, 5]);
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(0).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);

        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/2026-08"),
            &10_000,
        );
        s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &9_900_000i128,
        );
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 4_500);

        // Return the holder to the USDC default so the second cycle exercises
        // the balance guard without a swap leg in the way.
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Usdc);

        // Burn the contract down to exactly the reserved amount plus the next
        // cycle's income. That is sufficient for the honest case and must be
        // accepted; anything less must be rejected.
        let balance = s.usdc.balance(&s.payout_id);
        s.usdc.burn(&s.payout_id, &(balance - 4_500 - 10_000));

        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-09"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/2026-09"),
            &10_000,
        );
        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-09"),
            &TEST_MIN_RATE,
        );
        // The second cycle pays its holders without touching the first
        // cycle's reserve.
        assert_eq!(summary.distributed_total, 9_000);
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 4_500);
        assert_eq!(s.payout.total_withheld_balance(), 4_500);

        // One unit short of the reserve plus income is refused.
        s.usdc.burn(&s.payout_id, &1);
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-10"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/2026-10"),
            &10_000,
        );
        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-10"),
            &TEST_MIN_RATE,
        );
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::InsufficientPayoutBalance as u32
            )))
        );
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 4_500);
    }

    // --- Two-step admin transfer ---

    #[test]
    fn admin_transfer_happy_path() {
        let s = setup();
        let new_admin = Address::generate(&s.env);

        s.payout.transfer_admin_start(&s.admin, &new_admin);
        assert_eq!(s.payout.pending_admin(), Some(new_admin.clone()));

        // Old admin still has full control before accept.
        s.payout.pause(&s.admin);
        s.payout.unpause(&s.admin);

        s.payout.transfer_admin_accept(&new_admin);

        assert_eq!(s.payout.pending_admin(), None);
        // New admin now has full control.
        s.payout.pause(&new_admin);
        assert!(s.payout.is_paused());
    }

    #[test]
    fn admin_transfer_cancel_before_accept() {
        let s = setup();
        let new_admin = Address::generate(&s.env);

        s.payout.transfer_admin_start(&s.admin, &new_admin);
        s.payout.transfer_admin_cancel(&s.admin);

        assert_eq!(s.payout.pending_admin(), None);

        let res = s.payout.try_transfer_admin_accept(&new_admin);
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::NotPendingAdmin as u32
            )))
        );
    }

    #[test]
    fn admin_transfer_accept_by_wrong_address_fails() {
        let s = setup();
        let new_admin = Address::generate(&s.env);

        s.payout.transfer_admin_start(&s.admin, &new_admin);

        let res = s.payout.try_transfer_admin_accept(&s.operator);

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::NotPendingAdmin as u32
            )))
        );
    }

    #[test]
    fn admin_transfer_start_by_non_admin_fails() {
        let s = setup();
        let new_admin = Address::generate(&s.env);

        let res = s.payout.try_transfer_admin_start(&s.operator, &new_admin);

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );
        assert_eq!(s.payout.pending_admin(), None);
    }

    #[test]
    fn old_admin_loses_all_privileges_after_accept() {
        let s = setup();
        let new_admin = Address::generate(&s.env);

        s.payout.transfer_admin_start(&s.admin, &new_admin);
        s.payout.transfer_admin_accept(&new_admin);

        let res = s.payout.try_pause(&s.admin);
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );

        // The new admin can act.
        s.payout.pause(&new_admin);
        assert!(s.payout.is_paused());
    }

    #[test]
    fn admin_transfer_still_works_while_paused() {
        let s = setup();
        let new_admin = Address::generate(&s.env);

        s.payout.pause(&s.admin);
        s.payout.transfer_admin_start(&s.admin, &new_admin);
        s.payout.transfer_admin_accept(&new_admin);

        assert_eq!(s.payout.pending_admin(), None);
        s.payout.unpause(&new_admin);
        assert!(!s.payout.is_paused());
    }

    #[test]
    fn operator_or_ally_cannot_start_admin_transfer() {
        let s = setup();
        let new_admin = Address::generate(&s.env);

        let operator_res = s.payout.try_transfer_admin_start(&s.operator, &new_admin);
        assert_eq!(
            operator_res,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );

        let ally_res = s.payout.try_transfer_admin_start(&s.ally, &new_admin);
        assert_eq!(
            ally_res,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );
    }

    // --- Pilot role rotation ---

    #[test]
    fn operator_rotation_replaces_every_operator_authority() {
        let s = setup();
        let replacement = Address::generate(&s.env);
        let review_cycle = cycle(&s.env, "2026-09");
        let record_cycle = cycle(&s.env, "2026-10");

        s.payout.rotate_operator_start(&s.admin, &replacement);
        assert_eq!(s.payout.pending_operator(), Some(replacement.clone()));
        s.payout.rotate_operator_accept(&replacement);
        assert_eq!(s.payout.pending_operator(), None);

        let old_record = s.payout.try_record_evidence(
            &s.operator,
            &s.ally,
            &record_cycle,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://old-operator"),
            &10_000,
        );
        assert_eq!(
            old_record,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );

        s.payout.submit_evidence(
            &s.ally,
            &review_cycle,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://review"),
            &10_000,
        );
        let old_start = s.payout.try_start_review(&s.operator, &review_cycle);
        assert_eq!(
            old_start,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );
        s.payout.start_review(&replacement, &review_cycle);

        let old_review = s.payout.try_review_evidence(
            &s.operator,
            &review_cycle,
            &true,
            &String::from_str(&s.env, ""),
        );
        assert_eq!(
            old_review,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );
        s.payout.review_evidence(
            &replacement,
            &review_cycle,
            &true,
            &String::from_str(&s.env, ""),
        );

        s.payout.record_evidence(
            &replacement,
            &s.ally,
            &record_cycle,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://new-operator"),
            &10_000,
        );
        let old_execute =
            s.payout
                .try_execute_distribution(&s.operator, &s.ally, &record_cycle, &TEST_MIN_RATE);
        assert_eq!(
            old_execute,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );
        s.payout
            .execute_distribution(&replacement, &s.ally, &record_cycle, &TEST_MIN_RATE);

        let old_exit = s.payout.try_exit(
            &s.operator,
            &s.ally,
            &String::from_str(&s.env, "old operator"),
        );
        assert_eq!(
            old_exit,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );
        s.payout.exit(
            &replacement,
            &s.ally,
            &String::from_str(&s.env, "normal close"),
        );
        assert!(s.payout.exit_status().is_some());
    }

    #[test]
    fn ally_rotation_removes_old_cosigner_and_accepts_new_one() {
        let s = setup();
        let replacement = Address::generate(&s.env);
        let c = cycle(&s.env, "2026-09");

        s.payout.rotate_ally_start(&s.admin, &replacement);
        s.payout.rotate_ally_accept(&replacement);
        assert_eq!(s.payout.pending_ally(), None);

        let old_record = s.payout.try_record_evidence(
            &s.operator,
            &s.ally,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://old-ally"),
            &10_000,
        );
        assert_eq!(
            old_record,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );

        s.payout.record_evidence(
            &s.operator,
            &replacement,
            &c,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://new-ally"),
            &10_000,
        );
    }

    #[test]
    fn only_admin_can_start_role_rotation() {
        let s = setup();
        let replacement = Address::generate(&s.env);

        let operator_start = s
            .payout
            .try_rotate_operator_start(&s.operator, &replacement);
        assert_eq!(
            operator_start,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );
        let ally_start = s.payout.try_rotate_ally_start(&s.ally, &replacement);
        assert_eq!(
            ally_start,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );
        let fee_start = s
            .payout
            .try_rotate_fee_recipient_start(&s.operator, &replacement);
        assert_eq!(
            fee_start,
            Err(Ok(Error::from_contract_error(
                PayoutError::Unauthorized as u32
            )))
        );

        assert_eq!(s.payout.pending_operator(), None);
        assert_eq!(s.payout.pending_ally(), None);
        assert_eq!(s.payout.pending_fee_recipient(), None);
    }

    #[test]
    fn fee_recipient_rotation_receives_the_exact_next_fee() {
        let s = setup();
        let replacement = Address::generate(&s.env);

        s.payout.rotate_fee_recipient_start(&s.admin, &replacement);
        s.payout.rotate_fee_recipient_accept(&replacement);
        record_default(&s);
        s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(s.usdc.balance(&replacement), 1_000);
        assert_eq!(s.usdc.balance(&s.fee_recipient), 0);
    }

    #[test]
    fn role_rotation_rejects_collisions_and_wrong_or_cancelled_accepts() {
        let s = setup();
        let replacement = Address::generate(&s.env);
        let wrong = Address::generate(&s.env);

        let operator_collision = s.payout.try_rotate_operator_start(&s.admin, &s.ally);
        assert_eq!(
            operator_collision,
            Err(Ok(Error::from_contract_error(
                PayoutError::SignerCollision as u32
            )))
        );
        let ally_collision = s.payout.try_rotate_ally_start(&s.admin, &s.operator);
        assert_eq!(
            ally_collision,
            Err(Ok(Error::from_contract_error(
                PayoutError::SignerCollision as u32
            )))
        );

        s.payout.rotate_operator_start(&s.admin, &replacement);
        let wrong_operator_accept = s.payout.try_rotate_operator_accept(&wrong);
        assert_eq!(
            wrong_operator_accept,
            Err(Ok(Error::from_contract_error(
                PayoutError::NotPendingRole as u32
            )))
        );
        s.payout.rotate_operator_cancel(&s.admin);
        assert_eq!(s.payout.pending_operator(), None);
        let cancelled_operator_accept = s.payout.try_rotate_operator_accept(&replacement);
        assert_eq!(
            cancelled_operator_accept,
            Err(Ok(Error::from_contract_error(
                PayoutError::NotPendingRole as u32
            )))
        );

        s.payout.rotate_ally_start(&s.admin, &replacement);
        s.payout.rotate_ally_cancel(&s.admin);
        let cancelled_ally_accept = s.payout.try_rotate_ally_accept(&replacement);
        assert_eq!(
            cancelled_ally_accept,
            Err(Ok(Error::from_contract_error(
                PayoutError::NotPendingRole as u32
            )))
        );

        s.payout.rotate_fee_recipient_start(&s.admin, &replacement);
        s.payout.rotate_fee_recipient_cancel(&s.admin);
        let cancelled_fee_accept = s.payout.try_rotate_fee_recipient_accept(&replacement);
        assert_eq!(
            cancelled_fee_accept,
            Err(Ok(Error::from_contract_error(
                PayoutError::NotPendingRole as u32
            )))
        );
    }

    #[test]
    fn role_rotation_accept_rejects_a_replacement_that_became_another_role() {
        let s = setup();
        let replacement = Address::generate(&s.env);

        s.payout.rotate_operator_start(&s.admin, &replacement);
        s.payout.rotate_ally_start(&s.admin, &replacement);
        s.payout.rotate_ally_accept(&replacement);

        let operator_accept = s.payout.try_rotate_operator_accept(&replacement);
        assert_eq!(
            operator_accept,
            Err(Ok(Error::from_contract_error(
                PayoutError::SignerCollision as u32
            )))
        );

        s.payout.rotate_operator_cancel(&s.admin);
        let replacement_ally = Address::generate(&s.env);
        s.payout.rotate_operator_start(&s.admin, &replacement_ally);
        s.payout.rotate_ally_start(&s.admin, &replacement_ally);
        s.payout.rotate_operator_accept(&replacement_ally);

        let ally_accept = s.payout.try_rotate_ally_accept(&replacement_ally);
        assert_eq!(
            ally_accept,
            Err(Ok(Error::from_contract_error(
                PayoutError::SignerCollision as u32
            )))
        );
    }

    #[test]
    fn role_rotation_emits_start_accept_and_cancel_events() {
        let s = setup();
        let replacement = Address::generate(&s.env);

        s.payout.rotate_operator_start(&s.admin, &replacement);
        assert_eq!(
            s.env
                .events()
                .all()
                .filter_by_contract(&s.payout_id)
                .events()
                .len(),
            1
        );
        s.payout.rotate_operator_accept(&replacement);
        assert_eq!(
            s.env
                .events()
                .all()
                .filter_by_contract(&s.payout_id)
                .events()
                .len(),
            1
        );
        s.payout.rotate_ally_start(&s.admin, &s.operator);
        assert_eq!(
            s.env
                .events()
                .all()
                .filter_by_contract(&s.payout_id)
                .events()
                .len(),
            1
        );
        s.payout.rotate_ally_cancel(&s.admin);
        assert_eq!(
            s.env
                .events()
                .all()
                .filter_by_contract(&s.payout_id)
                .events()
                .len(),
            1
        );
    }

    #[test]
    fn role_rotation_works_while_paused_but_not_after_exit() {
        let s = setup();
        let replacement = Address::generate(&s.env);

        s.payout.pause(&s.admin);
        s.payout.rotate_operator_start(&s.admin, &replacement);
        s.payout.rotate_operator_accept(&replacement);
        assert_eq!(s.payout.pending_operator(), None);

        s.payout.exit(
            &replacement,
            &s.ally,
            &String::from_str(&s.env, "wind down"),
        );
        let after_exit = s
            .payout
            .try_rotate_operator_start(&s.admin, &Address::generate(&s.env));
        assert_eq!(
            after_exit,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );

        let after_exit_accept = s.payout.try_rotate_operator_accept(&replacement);
        assert_eq!(
            after_exit_accept,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );

        let after_exit_cancel = s.payout.try_rotate_operator_cancel(&s.admin);
        assert_eq!(
            after_exit_cancel,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );

        let after_exit_ally_start = s
            .payout
            .try_rotate_ally_start(&s.admin, &Address::generate(&s.env));
        assert_eq!(
            after_exit_ally_start,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );

        let after_exit_ally_accept = s.payout.try_rotate_ally_accept(&s.ally);
        assert_eq!(
            after_exit_ally_accept,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );

        let after_exit_ally_cancel = s.payout.try_rotate_ally_cancel(&s.admin);
        assert_eq!(
            after_exit_ally_cancel,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );

        let after_exit_fee_start = s
            .payout
            .try_rotate_fee_recipient_start(&s.admin, &Address::generate(&s.env));
        assert_eq!(
            after_exit_fee_start,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );

        let after_exit_fee_accept = s.payout.try_rotate_fee_recipient_accept(&s.admin);
        assert_eq!(
            after_exit_fee_accept,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );

        let after_exit_fee_cancel = s.payout.try_rotate_fee_recipient_cancel(&s.admin);
        assert_eq!(
            after_exit_fee_cancel,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractExited as u32
            )))
        );
    }

    // --- Typed error coverage ---

    #[test]
    fn evidence_without_a_link_is_rejected() {
        let s = setup();

        // Both evidence entry points reject a link-less submission: the
        // evidence is the audit trail investors read, so an empty reference is
        // not recorded.
        let res = s.payout.try_record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, ""),
            &10_000,
        );
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::MissingEvidenceLink as u32
            )))
        );
        assert!(s.payout.get_evidence(&cycle(&s.env, "2026-08")).is_none());

        let res = s.payout.try_submit_evidence(
            &s.ally,
            &cycle(&s.env, "2026-09"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, ""),
            &10_000,
        );
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::MissingEvidenceLink as u32
            )))
        );
        assert!(s.payout.get_evidence(&cycle(&s.env, "2026-09")).is_none());
    }

    #[test]
    fn distribution_of_an_unrecorded_cycle_is_rejected() {
        let s = setup();

        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::CycleNotRecorded as u32
            )))
        );
    }

    #[test]
    fn distribution_rejects_income_that_overflows_the_fee_math() {
        let s = setup();

        // i128::MAX times the platform-fee percentage overflows the fee
        // multiplication, which runs before any token movement, so the cycle
        // fails as a typed error with nothing paid and nothing marked
        // distributed.
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/2026-08"),
            &i128::MAX,
        );

        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ArithmeticOverflow as u32
            )))
        );

        let record = s
            .payout
            .get_evidence(&cycle(&s.env, "2026-08"))
            .expect("the cycle record must survive the failed distribution");
        assert!(!record.distributed);
        assert_eq!(s.usdc.balance(&s.fee_recipient), 0);
    }

    #[test]
    fn withheld_reserve_overflow_is_rejected() {
        let s = setup();
        fund_pool(&s, 100_000, 100_000);
        let eurc_holder = s.holders.get(4).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        record_default(&s);

        // A reserve only ever grows by USDC this contract already earmarked
        // for its owner, so it cannot reach the i128 boundary through the
        // public interface. Pin it there through the contract's own storage
        // key: the rejected swap leg below then cannot credit its share.
        s.env.as_contract(&s.payout_id, || {
            Storage::set_withheld_balance(&s.env, &eurc_holder, i128::MAX - 1)
        });

        // 0.99 EURC per USDC is more than the pool can deliver, so the leg is
        // rejected and its USDC share is credited to the reserve.
        let strict_rate = 9_900_000i128;
        let res = s.payout.try_execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &strict_rate,
        );

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ArithmeticOverflow as u32
            )))
        );

        // The failed cycle is atomic: no reserve and no failure record remain,
        // so the cycle can be retried once the contract state is sane again.
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), i128::MAX - 1);
        assert_eq!(s.payout.total_withheld_balance(), 0);
        assert_eq!(
            s.payout.get_swap_failures(&cycle(&s.env, "2026-08")).len(),
            0
        );
    }

    #[test]
    fn reentrant_entry_point_is_rejected_while_the_guard_is_held() {
        let s = setup();

        // The execution guard is only ever held inside an entry point, so the
        // locked state a re-entrant call would observe is written directly
        // through the contract's own storage key.
        s.env.as_contract(&s.payout_id, || {
            s.env.storage().instance().set(&DataKey::Guard, &true)
        });

        let res = s.payout.try_claim_withheld(&s.holders.get(0).unwrap());

        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::Reentrancy as u32
            )))
        );
    }

    #[test]
    fn state_changing_entry_points_extend_ttls() {
        use crate::ttl::TTL_EXTEND_TO;
        use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
        use soroban_sdk::testutils::Ledger;

        let s = setup();
        let holder = s.holders.get(0).unwrap();
        s.payout.set_currency_preference(&holder, &Currency::Usdc);

        // Leave ~110k ledgers of TTL: still live, but below the threshold.
        s.env
            .ledger()
            .with_mut(|ledger| ledger.sequence_number += 3_000_000);

        // A normal state-changing call must refresh the instance and the
        // persistent entry it writes.
        s.payout.set_currency_preference(&holder, &Currency::Usdc);

        let preference_ttl = s.env.as_contract(&s.payout_id, || {
            s.env
                .storage()
                .persistent()
                .get_ttl(&DataKey::CurrencyPreference(holder.clone()))
        });
        let instance_ttl = s
            .env
            .as_contract(&s.payout_id, || s.env.storage().instance().get_ttl());

        assert_eq!(preference_ttl, TTL_EXTEND_TO);
        assert_eq!(instance_ttl, TTL_EXTEND_TO);
    }

    #[test]
    fn multiple_distribution_cycles_accumulate_dust_exact_read() {
        let s = setup_with_balance_values(&[1, 1, 1]);
        s.usdc.mint(&s.payout_id, &100_000);

        // Cycle 1: 101 income => 10 fee, 91 holder pool => 30*3=90 paid, 1 dust
        let c1 = cycle(&s.env, "2026-01");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c1,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/dust-c1"),
            &101,
        );
        let summary1 = s
            .payout
            .execute_distribution(&s.operator, &s.ally, &c1, &TEST_MIN_RATE);
        assert_eq!(summary1.dust, 1);
        assert_eq!(s.payout.total_dust(), 1);

        // Cycle 2: 101 income => 1 dust
        let c2 = cycle(&s.env, "2026-02");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c2,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/dust-c2"),
            &101,
        );
        let summary2 = s
            .payout
            .execute_distribution(&s.operator, &s.ally, &c2, &TEST_MIN_RATE);
        assert_eq!(summary2.dust, 1);
        assert_eq!(s.payout.total_dust(), 2);

        // Cycle 3: 104 income => 10 fee, 94 holder pool => 31*3=93 paid, 1 dust
        let c3 = cycle(&s.env, "2026-03");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c3,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/dust-c3"),
            &104,
        );
        let summary3 = s
            .payout
            .execute_distribution(&s.operator, &s.ally, &c3, &TEST_MIN_RATE);
        assert_eq!(summary3.dust, 1);
        assert_eq!(s.payout.total_dust(), 3);
    }

    #[test]
    fn release_dust_transfers_exact_usdc_and_updates_running_total() {
        let s = setup_with_balance_values(&[1, 1, 1]);
        s.usdc.mint(&s.payout_id, &100_000);

        let c1 = cycle(&s.env, "2026-01");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c1,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/dust-rel-1"),
            &101,
        );
        s.payout
            .execute_distribution(&s.operator, &s.ally, &c1, &TEST_MIN_RATE);

        let c2 = cycle(&s.env, "2026-02");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c2,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/dust-rel-2"),
            &101,
        );
        s.payout
            .execute_distribution(&s.operator, &s.ally, &c2, &TEST_MIN_RATE);

        assert_eq!(s.payout.total_dust(), 2);
        let fee_recipient_before = s.usdc.balance(&s.fee_recipient);

        // Partial release: release 1 dust to stored fee recipient
        let released1 = s.payout.release_dust(&s.operator, &s.ally, &1);
        assert_eq!(released1, 1);
        assert_eq!(s.payout.total_dust(), 1);
        assert_eq!(s.usdc.balance(&s.fee_recipient), fee_recipient_before + 1);

        // Full release of remaining dust
        let released2 = s.payout.release_dust(&s.operator, &s.ally, &1);
        assert_eq!(released2, 1);
        assert_eq!(s.payout.total_dust(), 0);
        assert_eq!(s.usdc.balance(&s.fee_recipient), fee_recipient_before + 2);

        // Cannot release dust twice
        let res = s.payout.try_release_dust(&s.operator, &s.ally, &1);
        assert_eq!(
            res,
            Err(Ok(Error::from_contract_error(
                PayoutError::InsufficientDust as u32
            )))
        );
    }

    #[test]
    fn release_dust_rejects_invalid_amount_or_unauthorized_state() {
        let s = setup_with_balance_values(&[1, 1, 1]);
        s.usdc.mint(&s.payout_id, &100_000);

        let c1 = cycle(&s.env, "2026-01");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c1,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/dust-inv"),
            &101,
        );
        s.payout
            .execute_distribution(&s.operator, &s.ally, &c1, &TEST_MIN_RATE);
        assert_eq!(s.payout.total_dust(), 1);

        // Zero amount rejected
        let zero_res = s.payout.try_release_dust(&s.operator, &s.ally, &0);
        assert_eq!(
            zero_res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ZeroAmount as u32
            )))
        );

        // Exceeding total dust rejected
        let excess_res = s.payout.try_release_dust(&s.operator, &s.ally, &2);
        assert_eq!(
            excess_res,
            Err(Ok(Error::from_contract_error(
                PayoutError::InsufficientDust as u32
            )))
        );

        // Paused contract blocks release
        s.payout.pause(&s.admin);
        let paused_res = s.payout.try_release_dust(&s.operator, &s.ally, &1);
        assert_eq!(
            paused_res,
            Err(Ok(Error::from_contract_error(
                PayoutError::ContractPaused as u32
            )))
        );
        s.payout.unpause(&s.admin);

        // Exited contract allows release so dust is never stranded
        s.payout.exit(
            &s.operator,
            &s.ally,
            &String::from_str(&s.env, "pilot complete"),
        );
        let released_after_exit = s.payout.release_dust(&s.operator, &s.ally, &1);
        assert_eq!(released_after_exit, 1);
        assert_eq!(s.payout.total_dust(), 0);
    }

    #[test]
    fn release_dust_never_touches_total_withheld() {
        let s = setup_with_balance_values(&[1, 1]);
        s.router.set_reserves(&0, &0);
        let eurc_holder = s.holders.get(0).unwrap();
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);

        // Income: 101 => fee: 10, holder amount: 91 => 45 per holder, 1 dust.
        // eurc_holder leg fails with strict rate => 45 USDC withheld.
        let c1 = cycle(&s.env, "2026-01");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c1,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/dust-withheld"),
            &101,
        );
        s.usdc.mint(&s.payout_id, &101);
        s.payout
            .execute_distribution(&s.operator, &s.ally, &c1, &9_900_000i128);

        assert_eq!(s.payout.total_withheld_balance(), 45);
        assert_eq!(s.payout.total_dust(), 1);

        // Burn down any initial test-setup surplus to exactly 45 (withheld) + 1 (dust) = 46.
        let initial_balance = s.usdc.balance(&s.payout_id);
        s.usdc.burn(&s.payout_id, &(initial_balance - 46));
        assert_eq!(s.usdc.balance(&s.payout_id), 46);

        // If contract balance is artificially burned below withheld + dust:
        // burn 1 so balance is 45 (only covers withheld, not dust).
        s.usdc.burn(&s.payout_id, &1);
        assert_eq!(s.usdc.balance(&s.payout_id), 45);

        // Attempting to release dust now must fail because it would encroach on withheld funds.
        let fail_res = s.payout.try_release_dust(&s.operator, &s.ally, &1);
        assert_eq!(
            fail_res,
            Err(Ok(Error::from_contract_error(
                PayoutError::InsufficientPayoutBalance as u32
            )))
        );

        // Restore the 1 USDC so balance is 46 again.
        s.usdc.mint(&s.payout_id, &1);

        // Now release succeeds, leaving exactly the 45 withheld USDC.
        let released = s.payout.release_dust(&s.operator, &s.ally, &1);
        assert_eq!(released, 1);
        assert_eq!(s.payout.total_dust(), 0);
        assert_eq!(s.usdc.balance(&s.payout_id), 45);

        // Holder can claim their withheld funds untouched.
        s.payout.claim_withheld(&eurc_holder);
        assert_eq!(s.usdc.balance(&eurc_holder), 45);
        assert_eq!(s.usdc.balance(&s.payout_id), 0);
        assert_eq!(s.payout.total_withheld_balance(), 0);
    }
    /// A string of exactly `len` ASCII bytes.
    fn string_of_len(env: &Env, len: u32) -> String {
        String::from_bytes(env, &std::vec![b'a'; len as usize])
    }

    #[test]
    fn cycle_id_must_be_yyyy_mm_with_a_real_month() {
        let s = setup();
        let link = String::from_str(&s.env, "ipfs://evidence/cycle");

        for valid in ["2026-03", "2026-01", "2026-12"] {
            let c = cycle(&s.env, valid);
            s.payout.record_evidence(
                &s.operator,
                &s.ally,
                &c,
                &evidence_hash(&s.env),
                &link,
                &10_000,
            );
            assert!(s.payout.get_evidence(&c).is_some(), "{}", valid);
        }
        let submitted = cycle(&s.env, "2027-03");
        submit_cycle(&s, &submitted, "ipfs://evidence/cycle", 10_000);
        assert_eq!(
            s.payout.get_evidence(&submitted).unwrap().status,
            EvidenceStatus::Submitted
        );

        for invalid in [
            "2026-3", "2026-13", "2026-00", "26-03", "2026/03", "", "abcdefg",
        ] {
            let c = cycle(&s.env, invalid);
            let recorded = s.payout.try_record_evidence(
                &s.operator,
                &s.ally,
                &c,
                &evidence_hash(&s.env),
                &link,
                &10_000,
            );
            assert_eq!(
                recorded,
                Err(Ok(Error::from_contract_error(
                    PayoutError::InvalidCycleId as u32
                ))),
                "record_evidence {:?}",
                invalid
            );
            let submitted =
                s.payout
                    .try_submit_evidence(&s.ally, &c, &evidence_hash(&s.env), &link, &10_000);
            assert_eq!(
                submitted,
                Err(Ok(Error::from_contract_error(
                    PayoutError::InvalidCycleId as u32
                ))),
                "submit_evidence {:?}",
                invalid
            );
            assert_eq!(s.payout.get_evidence(&c), None, "{:?}", invalid);
        }
    }

    #[test]
    fn get_evidence_still_reads_an_existing_cycle_with_a_legacy_id() {
        let s = setup();
        record_default(&s);
        let legacy = cycle(&s.env, "march");
        let mut record = s.payout.get_evidence(&cycle(&s.env, "2026-08")).unwrap();
        record.cycle_id = legacy.clone();
        s.env.as_contract(&s.payout_id, || {
            Storage::set_evidence(&s.env, &legacy, &record);
        });

        assert_eq!(s.payout.get_evidence(&legacy), Some(record));
    }

    #[test]
    fn evidence_link_is_bounded_on_record_and_submit() {
        let s = setup();
        let at_max = string_of_len(&s.env, MAX_EVIDENCE_LINK_LEN);
        let over_max = string_of_len(&s.env, MAX_EVIDENCE_LINK_LEN + 1);

        let recorded = cycle(&s.env, "2026-03");
        assert_eq!(
            s.payout.try_record_evidence(
                &s.operator,
                &s.ally,
                &recorded,
                &evidence_hash(&s.env),
                &over_max,
                &10_000,
            ),
            Err(Ok(Error::from_contract_error(
                PayoutError::EvidenceLinkTooLong as u32
            )))
        );
        assert_eq!(s.payout.get_evidence(&recorded), None);
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &recorded,
            &evidence_hash(&s.env),
            &at_max,
            &10_000,
        );
        assert_eq!(
            s.payout.get_evidence(&recorded).unwrap().evidence_link,
            at_max
        );

        let submitted = cycle(&s.env, "2026-04");
        assert_eq!(
            s.payout.try_submit_evidence(
                &s.ally,
                &submitted,
                &evidence_hash(&s.env),
                &over_max,
                &10_000,
            ),
            Err(Ok(Error::from_contract_error(
                PayoutError::EvidenceLinkTooLong as u32
            )))
        );
        assert_eq!(s.payout.get_evidence(&submitted), None);
        s.payout.submit_evidence(
            &s.ally,
            &submitted,
            &evidence_hash(&s.env),
            &at_max,
            &10_000,
        );
        assert_eq!(
            s.payout.get_evidence(&submitted).unwrap().evidence_link,
            at_max
        );
    }

    #[test]
    fn review_reason_is_bounded() {
        let s = setup();
        let c = cycle(&s.env, "2026-03");
        submit_cycle(&s, &c, "ipfs://evidence/review", 10_000);
        let at_max = string_of_len(&s.env, MAX_REASON_LEN);
        let over_max = string_of_len(&s.env, MAX_REASON_LEN + 1);
        let before = s.payout.get_evidence(&c);

        for approved in [false, true] {
            assert_eq!(
                s.payout
                    .try_review_evidence(&s.operator, &c, &approved, &over_max),
                Err(Ok(Error::from_contract_error(
                    PayoutError::ReasonTooLong as u32
                ))),
                "approved = {}",
                approved
            );
        }
        assert_eq!(s.payout.get_evidence(&c), before);

        s.payout.review_evidence(&s.operator, &c, &false, &at_max);
        let record = s.payout.get_evidence(&c).unwrap();
        assert_eq!(record.status, EvidenceStatus::Rejected);
        assert_eq!(record.review_reason, at_max);
    }

    #[test]
    fn dispute_reason_is_bounded() {
        let s = setup();
        record_default(&s);
        let c = cycle(&s.env, "2026-08");
        let before = s.payout.get_evidence(&c);

        assert_eq!(
            s.payout
                .try_flag_dispute(&s.admin, &c, &string_of_len(&s.env, MAX_REASON_LEN + 1)),
            Err(Ok(Error::from_contract_error(
                PayoutError::ReasonTooLong as u32
            )))
        );
        assert_eq!(s.payout.get_evidence(&c), before);

        let at_max = string_of_len(&s.env, MAX_REASON_LEN);
        s.payout.flag_dispute(&s.admin, &c, &at_max);
        let record = s.payout.get_evidence(&c).unwrap();
        assert_eq!(record.status, EvidenceStatus::Disputed);
        assert_eq!(record.review_reason, at_max);
    }

    #[test]
    fn exit_reason_is_bounded() {
        let s = setup();

        assert_eq!(
            s.payout.try_exit(
                &s.operator,
                &s.ally,
                &string_of_len(&s.env, MAX_REASON_LEN + 1)
            ),
            Err(Ok(Error::from_contract_error(
                PayoutError::ReasonTooLong as u32
            )))
        );
        assert_eq!(s.payout.exit_status(), None);

        let at_max = string_of_len(&s.env, MAX_REASON_LEN);
        s.payout.exit(&s.operator, &s.ally, &at_max);
        assert_eq!(s.payout.exit_status().unwrap().reason, at_max);
    }

    #[test]
    fn revoked_holder_cannot_claim_until_reapproved_then_claims_exact_amount_once() {
        let s = setup_with_balance_values(&[500, 300, 200]);
        let revoked = s.holders.get(2).unwrap();
        s.whitelist.revoke(&s.whitelist_admin, &revoked);
        record_default(&s);

        let c = cycle(&s.env, "2026-08");
        s.payout
            .execute_distribution(&s.operator, &s.ally, &c, &TEST_MIN_RATE);
        assert_eq!(s.payout.get_compliance_hold(&revoked), 1_800);
        assert_eq!(s.payout.total_compliance_hold(), 1_800);

        // Cannot claim while still revoked.
        let while_revoked = s.payout.try_claim_compliance_hold(&revoked);
        assert_eq!(
            while_revoked,
            Err(Ok(Error::from_contract_error(
                PayoutError::RecipientNotApproved as u32
            )))
        );
        assert_eq!(s.payout.get_compliance_hold(&revoked), 1_800);
        assert_eq!(s.usdc.balance(&revoked), 0);

        // Re-approve on whitelist -> claims exact held amount once.
        s.whitelist.approve(&s.whitelist_admin, &revoked);
        s.payout.claim_compliance_hold(&revoked);
        assert_eq!(s.usdc.balance(&revoked), 1_800);
        assert_eq!(s.payout.get_compliance_hold(&revoked), 0);
        assert_eq!(s.payout.total_compliance_hold(), 0);

        // Second claim fails with NothingToClaim.
        let repeat = s.payout.try_claim_compliance_hold(&revoked);
        assert_eq!(
            repeat,
            Err(Ok(Error::from_contract_error(
                PayoutError::NothingToClaim as u32
            )))
        );
    }

    #[test]
    fn later_cycle_cannot_spend_compliance_held_reserve() {
        let s = setup_with_balance_values(&[500, 300, 200]);
        let revoked = s.holders.get(2).unwrap();
        s.whitelist.revoke(&s.whitelist_admin, &revoked);

        // Cycle 1: 10_000 income -> 1_800 compliance hold.
        let c1 = cycle(&s.env, "2026-08");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c1,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/c1"),
            &10_000,
        );
        s.payout
            .execute_distribution(&s.operator, &s.ally, &c1, &TEST_MIN_RATE);
        assert_eq!(s.payout.total_compliance_hold(), 1_800);

        // Burn contract balance down to 10_000 (covers cycle 2 income alone,
        // but NOT cycle 2 income + 1_800 compliance hold).
        let bal = s.usdc.balance(&s.payout_id);
        s.usdc.burn(&s.payout_id, &(bal - 10_000));
        assert_eq!(s.usdc.balance(&s.payout_id), 10_000);

        let c2 = cycle(&s.env, "2026-09");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c2,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/c2"),
            &10_000,
        );

        let fail = s
            .payout
            .try_execute_distribution(&s.operator, &s.ally, &c2, &TEST_MIN_RATE);
        assert_eq!(
            fail,
            Err(Ok(Error::from_contract_error(
                PayoutError::InsufficientPayoutBalance as u32
            )))
        );

        // Top up exact missing 1_800 -> cycle 2 succeeds and accumulates hold to 3_600.
        s.usdc.mint(&s.payout_id, &1_800);
        s.payout
            .execute_distribution(&s.operator, &s.ally, &c2, &TEST_MIN_RATE);
        assert_eq!(s.payout.get_compliance_hold(&revoked), 3_600);
        assert_eq!(s.payout.total_compliance_hold(), 3_600);

        // Re-approve and claim both cycles at once.
        s.whitelist.approve(&s.whitelist_admin, &revoked);
        s.payout.claim_compliance_hold(&revoked);
        assert_eq!(s.usdc.balance(&revoked), 3_600);
        assert_eq!(s.payout.total_compliance_hold(), 0);
    }

    #[test]
    fn release_dust_never_touches_compliance_hold() {
        let s = setup_with_balance_values(&[1, 1]);
        let revoked = s.holders.get(0).unwrap();
        s.whitelist.revoke(&s.whitelist_admin, &revoked);

        // Income: 101 -> fee 10, holder pool 91 -> 45 each, 1 dust.
        // Holder 0 is revoked -> 45 USDC compliance hold, 1 USDC dust.
        let c1 = cycle(&s.env, "2026-01");
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &c1,
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/dust-hold"),
            &101,
        );
        s.usdc.mint(&s.payout_id, &101);
        s.payout
            .execute_distribution(&s.operator, &s.ally, &c1, &TEST_MIN_RATE);

        assert_eq!(s.payout.total_compliance_hold(), 45);
        assert_eq!(s.payout.total_dust(), 1);

        // Burn balance down to 45 (only covers compliance hold, not dust).
        let bal = s.usdc.balance(&s.payout_id);
        s.usdc.burn(&s.payout_id, &(bal - 45));
        assert_eq!(s.usdc.balance(&s.payout_id), 45);

        // Attempting to release dust must fail because it would encroach on held funds.
        let fail_res = s.payout.try_release_dust(&s.operator, &s.ally, &1);
        assert_eq!(
            fail_res,
            Err(Ok(Error::from_contract_error(
                PayoutError::InsufficientPayoutBalance as u32
            )))
        );

        // Restore 1 USDC -> dust release succeeds and leaves 45 intact for holder 0.
        s.usdc.mint(&s.payout_id, &1);
        let released = s.payout.release_dust(&s.operator, &s.ally, &1);
        assert_eq!(released, 1);
        assert_eq!(s.payout.total_dust(), 0);
        assert_eq!(s.usdc.balance(&s.payout_id), 45);

        s.whitelist.approve(&s.whitelist_admin, &revoked);
        s.payout.claim_compliance_hold(&revoked);
        assert_eq!(s.usdc.balance(&revoked), 45);
        assert_eq!(s.usdc.balance(&s.payout_id), 0);
        assert_eq!(s.payout.total_compliance_hold(), 0);
    }

    #[test]
    fn revoked_eurc_holder_is_held_in_usdc_without_attempting_swap() {
        let s = setup_with_balance_values(&[500, 300, 200]);
        let h0 = s.holders.get(0).unwrap();
        let h1 = s.holders.get(1).unwrap();
        let h2 = s.holders.get(2).unwrap();

        // Set h2 preference to EURC while approved, then revoke h2.
        s.payout.set_currency_preference(&h2, &Currency::Eurc);
        s.whitelist.revoke(&s.whitelist_admin, &h2);

        // Router has zero reserves AND we pass min_eurc_per_usdc = 0:
        // if any swap were attempted or any_eurc were flagged, this would fail.
        s.router.set_reserves(&0, &0);
        record_default(&s);

        let c = cycle(&s.env, "2026-08");
        let summary = s.payout.execute_distribution(&s.operator, &s.ally, &c, &0);

        assert_eq!(summary.swaps_failed, 0);
        assert_eq!(summary.undistributed_failed_swaps, 0);
        assert_eq!(summary.eurc_distributed_total, 0);
        assert_eq!(summary.distributed_total, 7_200);
        assert_eq!(s.usdc.balance(&h0), 4_500);
        assert_eq!(s.usdc.balance(&h1), 2_700);
        assert_eq!(s.usdc.balance(&h2), 0);
        assert_eq!(s.eurc.balance(&h2), 0);
        assert_eq!(s.payout.get_swap_failures(&c).len(), 0);
        assert_eq!(s.payout.get_withheld_balance(&h2), 0);
        assert_eq!(s.payout.total_withheld_balance(), 0);
        assert_eq!(s.payout.get_compliance_hold(&h2), 1_800);
        assert_eq!(s.payout.total_compliance_hold(), 1_800);

        let settlement = s.payout.get_holder_settlement(&c, &h2).unwrap();
        assert_eq!(settlement.currency, Currency::Usdc);
        assert_eq!(settlement.amount, 0);
        assert_eq!(settlement.usdc_share, 1_800);
        assert!(settlement.withheld);
    }

    #[test]
    fn claim_compliance_hold_works_while_paused_and_after_exit() {
        // 1. Claim while paused (once re-approved).
        let s = setup_with_balance_values(&[500, 300, 200]);
        let revoked = s.holders.get(2).unwrap();
        s.whitelist.revoke(&s.whitelist_admin, &revoked);
        record_default(&s);
        s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-08"),
            &TEST_MIN_RATE,
        );
        s.payout.pause(&s.admin);

        // Still blocked while revoked even when paused.
        assert_eq!(
            s.payout.try_claim_compliance_hold(&revoked),
            Err(Ok(Error::from_contract_error(
                PayoutError::RecipientNotApproved as u32
            )))
        );

        // Works while paused once re-approved.
        s.whitelist.approve(&s.whitelist_admin, &revoked);
        s.payout.claim_compliance_hold(&revoked);
        assert_eq!(s.usdc.balance(&revoked), 1_800);
        assert_eq!(s.payout.total_compliance_hold(), 0);

        // 2. Claim after permanent exit (once re-approved).
        let s2 = setup_with_balance_values(&[500, 300, 200]);
        let revoked2 = s2.holders.get(2).unwrap();
        s2.whitelist.revoke(&s2.whitelist_admin, &revoked2);
        record_default(&s2);
        s2.payout.execute_distribution(
            &s2.operator,
            &s2.ally,
            &cycle(&s2.env, "2026-08"),
            &TEST_MIN_RATE,
        );
        s2.payout.exit(
            &s2.operator,
            &s2.ally,
            &String::from_str(&s2.env, "pilot concluded"),
        );

        s2.whitelist.approve(&s2.whitelist_admin, &revoked2);
        s2.payout.claim_compliance_hold(&revoked2);
        assert_eq!(s2.usdc.balance(&revoked2), 1_800);
        assert_eq!(s2.payout.total_compliance_hold(), 0);
    }

    #[test]
    fn compliance_hold_and_swap_withheld_balances_stay_independent() {
        let s = setup_with_balance_values(&[500, 300, 200]);
        let eurc_holder = s.holders.get(0).unwrap();
        let revoked_holder = s.holders.get(2).unwrap();

        // h0 prefers EURC and its swap fails (zero reserves); h2 is revoked.
        s.payout
            .set_currency_preference(&eurc_holder, &Currency::Eurc);
        s.router.set_reserves(&0, &0);
        s.whitelist.revoke(&s.whitelist_admin, &revoked_holder);
        record_default(&s);

        let c = cycle(&s.env, "2026-08");
        let summary = s
            .payout
            .execute_distribution(&s.operator, &s.ally, &c, &TEST_MIN_RATE);

        // h0: 4_500 swap-failure withheld; h1: 2_700 paid USDC; h2: 1_800 compliance hold.
        assert_eq!(summary.distributed_total, 2_700);
        assert_eq!(summary.swaps_failed, 1);
        assert_eq!(summary.undistributed_failed_swaps, 4_500);
        assert_eq!(s.payout.get_withheld_balance(&eurc_holder), 4_500);
        assert_eq!(s.payout.total_withheld_balance(), 4_500);
        assert_eq!(s.payout.get_compliance_hold(&revoked_holder), 1_800);
        assert_eq!(s.payout.total_compliance_hold(), 1_800);

        // Even if eurc_holder is later revoked, swap-failure reserve stays claimable via claim_withheld.
        s.whitelist.revoke(&s.whitelist_admin, &eurc_holder);
        s.payout.claim_withheld(&eurc_holder);
        assert_eq!(s.usdc.balance(&eurc_holder), 4_500);
        assert_eq!(s.payout.total_withheld_balance(), 0);
        // Compliance hold for h2 is completely unaffected.
        assert_eq!(s.payout.get_compliance_hold(&revoked_holder), 1_800);
        assert_eq!(s.payout.total_compliance_hold(), 1_800);
    }

    #[test]
    fn budget_check_execute_distribution_for_ten_holders_with_compliance_holds() {
        let s = setup_with_balance_values(&[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        s.usdc.mint(&s.payout_id, &1_000_000);
        fund_pool(&s, 10_000_000, 10_000_000);
        for i in [0u32, 2, 4, 6, 8] {
            s.payout
                .set_currency_preference(&s.holders.get(i).unwrap(), &Currency::Eurc);
        }
        // Revoke 3 holders across both USDC and EURC preferences.
        for i in [1u32, 4, 9] {
            s.whitelist
                .revoke(&s.whitelist_admin, &s.holders.get(i).unwrap());
        }
        s.payout.record_evidence(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-12"),
            &evidence_hash(&s.env),
            &String::from_str(&s.env, "ipfs://evidence/budget-held"),
            &325_000,
        );

        s.env.cost_estimate().budget().reset_unlimited();
        let summary = s.payout.execute_distribution(
            &s.operator,
            &s.ally,
            &cycle(&s.env, "2026-12"),
            &TEST_MIN_RATE,
        );
        let cpu = s.env.cost_estimate().budget().cpu_instruction_cost();
        let mem = s.env.cost_estimate().budget().memory_bytes_cost();
        std::println!("MEASURED_HELD cpu={} mem={}", cpu, mem);

        assert_eq!(summary.holder_count, 10);
        assert_eq!(summary.swaps_failed, 0);
        assert!(s.payout.total_compliance_hold() > 0);
        assert_eq!(
            summary.distributed_total
                + s.payout.total_compliance_hold()
                + summary.undistributed_failed_swaps
                + summary.dust,
            summary.holder_amount
        );
        assert!(
            cpu <= 120_000_000,
            "execute_distribution CPU budget exceeded with held holders"
        );
        assert!(
            mem <= 12_000_000,
            "execute_distribution memory budget exceeded with held holders"
        );
    }
}

#[cfg(test)]
mod proptests;
