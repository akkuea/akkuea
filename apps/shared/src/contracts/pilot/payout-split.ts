/**
 * @generated PilotPayoutSplit typed Soroban client from the local release WASM.
 * Regenerate with `stellar contract bindings typescript --wasm ...` whenever
 * the contract interface changes. This file keeps the repository's existing
 * post-processing: no wildcard SDK exports, a globalThis Buffer guard, and
 * stable PilotPayoutSplit client names for the webapp.
 */
import { Buffer } from "buffer";
import {
  Client as ContractClient,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  AssembledTransaction,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  u32,
  u64,
  i128,
  Option,
} from "@stellar/stellar-sdk/contract";

export type Timepoint = bigint;
export type Duration = bigint;

if (typeof globalThis !== "undefined" && !globalThis.Buffer) {
  (globalThis as typeof globalThis & { Buffer: typeof Buffer }).Buffer = Buffer;
}

/**
 * Settlement currency chosen by a token holder. Absence of a stored
 * preference resolves to `Usdc`, so pre-existing holders are unaffected.
 */
export type Currency =
  { tag: "Usdc"; values: void } | { tag: "Eurc"; values: void };

/**
 * Durable on-chain record of a permanent ally/property exit. Written exactly
 * once by `exit` and never removed: it is the terminal counterpart to the
 * reversible `pause` flag, letting a client distinguish "temporarily paused"
 * from "this pilot is over" without any off-chain state.
 */
export interface ExitRecord {
  /**
   * Ledger timestamp of the `exit` invocation.
   */
  at: u64;
  /**
   * Free-text reason supplied by the two signing parties. Deliberately a
   * string rather than an enum or hash-plus-off-chain-link so the dashboard
   * can render why the exit happened directly from on-chain state (see
   * docs/strategy/decision-log.md for the recorded rationale).
   */
  reason: string;
}

export interface HolderPayout {
  amount: i128;
  holder: string;
}

/**
 * Role whose address can be rotated by the admin through a two-step flow.
 */
export type RotationRole =
  | { tag: "Operator"; values: void }
  | { tag: "Ally"; values: void }
  | { tag: "PlatformFeeRecipient"; values: void };

export interface EvidenceRecord {
  cycle_id: string;
  distributed: boolean;
  /**
   * Ledger timestamp the payout executed. Zero until it does.
   *
   * Stored on the record rather than left to events, because an investor
   * judging on-time against late needs this fact to outlive the RPC's event
   * retention window.
   */
  distributed_at: u64;
  /**
   * The cycle's payout summary, written when the distribution executes.
   *
   * All-zero (with this cycle's id) until then; `distributed` is the flag
   * that says whether it is real. Stored inline rather than as an
   * `Option<DistributionSummary>` because the contracttype XDR derive does
   * not support `Option<UDT>` struct fields, and carried on this record
   * rather than under a second key so a ten-holder distribution stays inside
   * the network's footprint limit while the facts still outlive the emitted
   * event.
   */
  distribution: DistributionSummary;
  evidence_hash: Buffer;
  evidence_link: string;
  recorded_at: u64;
  /**
   * Operator's stated reason on rejection or dispute. Empty otherwise.
   */
  review_reason: string;
  /**
   * Ledger timestamp the operator reviewed it. Zero while unreviewed.
   */
  reviewed_at: u64;
  /**
   * What each holder actually received for this cycle, or why their share
   * was withheld, written alongside the distribution. Empty until the cycle
   * distributes. Every amount here is what the contract transferred, never
   * a client-side recomputation that could drift from it.
   */
  settlements: Array<HolderSettlement>;
  /**
   * Where this cycle sits in the human review lifecycle.
   */
  status: EvidenceStatus;
  /**
   * Ledger timestamp the ally submitted the evidence.
   */
  submitted_at: u64;
  total_income: i128;
}

/**
 * Human review lifecycle of a cycle's income evidence.
 *
 * The pilot's credibility argument rests on an investor being able to see that
 * a real person reviewed the ally's evidence, so every transition here is an
 * on-chain fact with its own event, not a client-side label.
 */
export type EvidenceStatus =
  | { tag: "Submitted"; values: void }
  | { tag: "UnderReview"; values: void }
  | { tag: "Approved"; values: void }
  | { tag: "Rejected"; values: void }
  | { tag: "Disputed"; values: void };

/**
 * Durable, per-cycle record of what one holder actually received.
 *
 * Written during `execute_distribution` and never derived off-chain, so an
 * investor's payout history survives the RPC event retention window and is
 * always the amount the contract actually transferred, not a client-side
 * recomputation that could drift from it.
 */
export interface HolderSettlement {
  /**
   * Amount delivered to the holder, denominated in `currency`. Zero when the
   * share was withheld and remains claimable in USDC.
   */
  amount: i128;
  /**
   * Currency the holder was actually settled in. On a failed EURC swap leg
   * this records the intended currency (EURC) alongside `withheld = true`.
   */
  currency: Currency;
  cycle_id: string;
  holder: string;
  /**
   * The holder's pro-rata USDC share for this cycle, before any conversion.
   */
  usdc_share: i128;
  /**
   * True when the EURC leg failed: `usdc_share` USDC is reserved in this
   * contract and releasable through `claim_withheld`.
   */
  withheld: boolean;
}

/**
 * On-chain record of one rejected swap leg. Persisted per cycle so a rejected
 * payout is auditable instead of silent; the corresponding USDC stays in this
 * contract, reserved for the affected holder.
 */
export interface SwapFailureRecord {
  amount_usdc: i128;
  holder: string;
  /**
   * `PayoutError` discriminant describing why the leg was rejected.
   */
  reason_code: u32;
}

/**
 * Current payout configuration, read from the existing address storage keys.
 */
export interface PayoutSplitConfig {
  admin: string;
  ally: string;
  eurc_token: string;
  income_token: string;
  operator: string;
  platform_fee_recipient: string;
  swap_router: string;
  usdc_token: string;
  whitelist: string;
}

/**
 * Live EURC settlement configuration reported to the dashboard. Replaces the
 * retired hardcoded `"stubbed-fast-follow"` marker.
 */
export interface EurcSwapPathStatus {
  eurc_token: string;
  swap_router: string;
  usdc_token: string;
}

export interface DistributionSummary {
  cycle_id: string;
  /**
   * Sum of pro-rata shares fully delivered, whether paid in USDC directly
   * or swapped into EURC. Rejected swap legs are not counted here.
   */
  distributed_total: i128;
  dust: i128;
  /**
   * EURC actually received across successful swap legs.
   */
  eurc_distributed_total: i128;
  holder_amount: i128;
  holder_count: u32;
  platform_fee: i128;
  /**
   * Number of holders whose EURC swap leg was rejected this cycle.
   */
  swaps_failed: u32;
  total_income: i128;
  /**
   * USDC withheld in this contract for holders whose swap legs failed.
   */
  undistributed_failed_swaps: i128;
}

export const PayoutError = {
  1: { message: "AlreadyInitialized" },
  2: { message: "NotInitialized" },
  3: { message: "Unauthorized" },
  4: { message: "ContractPaused" },
  5: { message: "InvalidEvidenceHash" },
  6: { message: "MissingEvidenceLink" },
  7: { message: "ZeroAmount" },
  8: { message: "CycleAlreadyRecorded" },
  9: { message: "CycleNotRecorded" },
  10: { message: "CycleAlreadyDistributed" },
  11: { message: "EmptyHolderSet" },
  12: { message: "RecipientNotApproved" },
  13: { message: "ArithmeticOverflow" },
  14: { message: "InsufficientPayoutBalance" },
  15: { message: "Reentrancy" },
  16: { message: "InternalInvariant" },
  17: { message: "SignerCollision" },
  /**
   * A per-holder swap leg failed at the external venue (illiquidity, venue error).
   * The leg is rejected for that holder only; other holders are unaffected.
   */
  18: { message: "SwapFailed" },
  /**
   * The swap delivered less than the signed minimum-received bound.
   */
  19: { message: "SlippageExceeded" },
  /**
   * EURC/swap-router configuration is missing or inconsistent.
   */
  20: { message: "RouterNotConfigured" },
  /**
   * A cycle with EURC-preference holders was executed without a positive
   * minimum exchange rate bound.
   */
  21: { message: "InvalidMinRate" },
  /**
   * The ally/property relationship has been permanently terminated via
   * `exit`; evidence recording and distribution execution are rejected
   * forever after. Distinct from `ContractPaused`, which is reversible.
   */
  22: { message: "ContractExited" },
  /**
   * `exit` was invoked without a non-empty reason string.
   */
  23: { message: "MissingExitReason" },
  /**
   * Distribution was requested for a cycle whose evidence is not approved.
   */
  24: { message: "EvidenceNotApproved" },
  /**
   * A review was requested on a cycle that is not awaiting one.
   */
  25: { message: "InvalidStatusTransition" },
  /**
   * A rejection or dispute was submitted without a reason string.
   */
  26: { message: "MissingReviewReason" },
  /**
   * No evidence record exists for the cycle.
   */
  27: { message: "EvidenceNotFound" },
  /**
   * Number of holders exceeds the maximum supported bound.
   */
  28: { message: "TooManyHolders" },
  /**
   * `transfer_admin_accept` was called by an address that does not match
   * the pending admin recorded by `transfer_admin_start`, or no transfer
   * is pending at all.
   */
  29: { message: "NotPendingAdmin" },
  /**
   * `claim_withheld` was invoked with no USDC currently reserved for the
   * caller. Either the holder never had a failed swap leg, or the withheld
   * balance was already claimed: this contract never releases the same
   * reservable unit twice.
   */
  30: { message: "NothingToClaim" },
  /**
   * The income-token balances sum to more than its total supply, so the
   * pro-rata split would pay out more than the cycle's holder pool.
   */
  31: { message: "HolderBalancesExceedSupply" },
  /**
   * A role accept call did not match the pending address for that role.
   */
  32: { message: "NotPendingRole" },
  33: { message: "InvalidCycleId" },
  34: { message: "EvidenceLinkTooLong" },
  35: { message: "ReasonTooLong" },
  36: { message: "InsufficientDust" },
};

export interface DustReleasedEvent {
  amount: i128;
  recipient: string;
}

export interface SwapFailedEvent {
  amount_usdc_retained: i128;
  cycle_id: string;
  holder: string;
  /**
   * `PayoutError` discriminant describing why the leg was rejected.
   */
  reason_code: u32;
}

/**
 * Emitted once when the ally/property relationship is permanently terminated.
 * Clients can watch this to render the terminal state without polling
 * `exit_status`.
 */
export interface ExitRecordedEvent {
  ally: string;
  at: u64;
  operator: string;
  reason: string;
}

export interface SwapExecutedEvent {
  amount_eurc_out: i128;
  amount_usdc_in: i128;
  cycle_id: string;
  holder: string;
}

export interface WithheldClaimedEvent {
  amount_usdc: i128;
  holder: string;
}

export interface EvidenceDisputedEvent {
  caller: string;
  cycle_id: string;
  disputed_at: u64;
  reason: string;
}

export interface EvidenceRecordedEvent {
  ally: string;
  cycle_id: string;
  operator: string;
  total_income: i128;
}

export interface EvidenceReviewedEvent {
  approved: boolean;
  cycle_id: string;
  operator: string;
  reason: string;
  reviewed_at: u64;
}

export interface EvidenceSubmittedEvent {
  ally: string;
  cycle_id: string;
  submitted_at: u64;
  total_income: i128;
}

export interface PayoutInitializedEvent {
  admin: string;
  ally: string;
  operator: string;
}

export interface EvidenceResubmittedEvent {
  ally: string;
  cycle_id: string;
  /**
   * The status the resubmission replaced: `Rejected` or `Disputed`.
   */
  previous_status: EvidenceStatus;
  submitted_at: u64;
  total_income: i128;
}

export interface RoleRotationStartedEvent {
  current: string;
  pending: string;
  role: RotationRole;
}

export interface AdminTransferStartedEvent {
  current_admin: string;
  new_admin: string;
}

export interface RoleRotationAcceptedEvent {
  previous: string;
  replacement: string;
  role: RotationRole;
}

export interface AdminTransferAcceptedEvent {
  new_admin: string;
  old_admin: string;
}

export interface CurrencyPreferenceSetEvent {
  currency: Currency;
  holder: string;
}

export interface RoleRotationCancelledEvent {
  admin: string;
  role: RotationRole;
}

export interface AdminTransferCancelledEvent {
  admin: string;
}

export type DataKey =
  | { tag: "Admin"; values: void }
  | { tag: "Operator"; values: void }
  | { tag: "Ally"; values: void }
  | { tag: "PlatformFeeRecipient"; values: void }
  | { tag: "IncomeToken"; values: void }
  | { tag: "Whitelist"; values: void }
  | { tag: "UsdcToken"; values: void }
  | { tag: "EurcToken"; values: void }
  | { tag: "SwapRouter"; values: void }
  | { tag: "Paused"; values: void }
  | { tag: "Guard"; values: void }
  | { tag: "Evidence"; values: readonly [string] }
  | { tag: "CurrencyPreference"; values: readonly [string] }
  | { tag: "SwapFailures"; values: readonly [string] }
  | { tag: "Exit"; values: void }
  | { tag: "WithheldBalance"; values: readonly [string] }
  | { tag: "TotalWithheld"; values: void }
  | { tag: "PendingAdmin"; values: void }
  | { tag: "PendingOperator"; values: void }
  | { tag: "PendingAlly"; values: void }
  | { tag: "PendingPlatformFeeRecipient"; values: void };

export interface PilotPayoutSplitClientInterface {
  /**
   * Construct and simulate a config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Read the current configuration without authorization, including while
   * paused or after exit. Pending rotations do not change these addresses.
   */
  config: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<PayoutSplitConfig>>;

  /**
   * Construct and simulate a exit transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permanently terminate the ally/property relationship.
   *
   * One-way and irreversible: once called, `record_evidence` and
   * `execute_distribution` reject every subsequent invocation with
   * `PayoutError::ContractExited`, and no un-exit or reversal function
   * exists. This is deliberately a separate gate from `pause`/`unpause`:
   * pause is reversible and operational, exit is terminal and factual, so a
   * client can always tell "temporarily paused" from "this pilot is over."
   *
   * Gated by the same two-signer authorization as
   * `execute_distribution`: both `operator` and `ally` must authorize the
   * same invocation, since ending the relationship is at least as
   * consequential as approving a distribution. The `reason` is stored and
   * exposed on-chain via `exit_status` so a client can render why and when
   * the exit happened without any off-chain state.
   *
   * This function records the fact of exit only. It does not attempt any
   * fund-recovery, refund, pro-rata unwind, or legal wind-down logic: what
   * happens to already-collected or future funds is an open pr
   */
  exit: (
    {
      operator,
      ally,
      reason,
    }: { operator: string; ally: string; reason: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a pause transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pause evidence recording, preference changes, and distribution execution.
   */
  pause: (
    { admin }: { admin: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a unpause transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Resume evidence recording, preference changes, and distribution execution.
   */
  unpause: (
    { admin }: { admin: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a is_paused transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return whether the contract is paused.
   */
  is_paused: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<boolean>>;

  /**
   * Construct and simulate a initialize transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Initialize payout configuration, including the two required evidence approvers.
   *
   * `eurc_token` is the EURC asset contract offered as settlement alternative
   * and `swap_router` the verified Soroswap AMM router used to convert USDC
   * shares at payout time. Both are stored, never hardcoded.
   */
  initialize: (
    {
      admin,
      operator,
      ally,
      platform_fee_recipient,
      income_token,
      whitelist,
      usdc_token,
      eurc_token,
      swap_router,
    }: {
      admin: string;
      operator: string;
      ally: string;
      platform_fee_recipient: string;
      income_token: string;
      whitelist: string;
      usdc_token: string;
      eurc_token: string;
      swap_router: string;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a exit_status transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the terminal exit record, or `None` while the pilot is active.
   *
   * Read-only and self-contained: a client needs no cross-contract call and
   * no off-chain state to distinguish "not exited" (None) from a permanent
   * exit (the recorded reason and timestamp).
   */
  exit_status: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<ExitRecord>>>;

  /**
   * Construct and simulate a flag_dispute transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Flag a cycle as disputed. Callable by the admin or the operator.
   *
   * Any cycle that has not been distributed can be disputed, including one
   * already disputed (the newer reason replaces the older one). A disputed
   * cycle cannot be distributed until the ally resubmits it under the same
   * `cycle_id` through `submit_evidence` and the operator reviews and
   * approves it again. It counts against the ally in the investor timeline.
   *
   * Rejected after `exit`, like every other evidence action. Deliberately
   * not blocked by `pause`: a dispute can only stop money from moving, so
   * the admin or operator must be able to freeze a suspicious cycle while
   * an incident is under review, before anyone unpauses.
   */
  flag_dispute: (
    {
      caller,
      cycle_id,
      reason,
    }: { caller: string; cycle_id: string; reason: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a get_evidence transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return an evidence record for a cycle, if present.
   */
  get_evidence: (
    { cycle_id }: { cycle_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<EvidenceRecord>>>;

  /**
   * Construct and simulate a pending_ally transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_ally: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<string>>>;

  /**
   * Construct and simulate a start_review transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Move a submitted cycle into `UnderReview`.
   *
   * This exists so an ally can see that their submission was actually picked
   * up, instead of staring at an unchanged `Submitted` badge for days.
   */
  start_review: (
    { operator, cycle_id }: { operator: string; cycle_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a pending_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the pending admin, if a transfer is in progress.
   */
  pending_admin: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<string>>>;

  /**
   * Construct and simulate a claim_withheld transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Release USDC this contract withheld after a failed EURC swap leg.
   *
   * Self-serve and paid in USDC: the withheld amount is the holder's own
   * pro-rata share that never left this contract, so a failed swap leg can
   * never permanently strand it.
   *
   * Deliberately NOT gated by `pause`, `exit`, or the whitelist. Those gates
   * exist to stop new obligations being created; refusing to return money
   * this contract already holds for its owner would turn an operational
   * pause or a wind-down into a fund loss, which is exactly what the pilot
   * forbids. The reserved balance is zeroed before the transfer, so a repeat
   * or re-entrant call is rejected with `NothingToClaim` rather than paying
   * twice.
   */
  claim_withheld: (
    { holder }: { holder: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a record_evidence transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Record a monthly income evidence reference and approve the distribution amount.
   *
   * Both `operator` and `ally` must sign the same invocation through native Soroban auth.
   */
  record_evidence: (
    {
      operator,
      ally,
      cycle_id,
      evidence_hash,
      evidence_link,
      total_income,
    }: {
      operator: string;
      ally: string;
      cycle_id: string;
      evidence_hash: Buffer;
      evidence_link: string;
      total_income: i128;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a review_evidence transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Approve or reject a cycle's evidence, with a reason on rejection.
   */
  review_evidence: (
    {
      operator,
      cycle_id,
      approved,
      reason,
    }: {
      operator: string;
      cycle_id: string;
      approved: boolean;
      reason: string;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a submit_evidence transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Submit a cycle's income evidence for review.
   *
   * Only the ally signs. The cycle enters `Submitted` and waits for the
   * operator, which is what makes the review queue an on-chain fact rather
   * than an off-chain bookkeeping table. A rejected or disputed cycle may be
   * submitted again under the same `cycle_id`, which also emits `resubmit`;
   * any other existing cycle, approved or distributed included, may not.
   */
  submit_evidence: (
    {
      ally,
      cycle_id,
      evidence_hash,
      evidence_link,
      total_income,
    }: {
      ally: string;
      cycle_id: string;
      evidence_hash: Buffer;
      evidence_link: string;
      total_income: i128;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a pending_operator transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_operator: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<string>>>;

  /**
   * Construct and simulate a get_swap_failures transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the swap legs rejected during a cycle's distribution.
   */
  get_swap_failures: (
    { cycle_id }: { cycle_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Array<SwapFailureRecord>>>;

  /**
   * Construct and simulate a rotate_ally_start transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Begin replacing the ally. The admin is the recovery authority, so the
   * current ally does not need to co-sign a lost-key recovery.
   */
  rotate_ally_start: (
    { admin, new_ally }: { admin: string; new_ally: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a rotate_ally_accept transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Accept a pending ally replacement. Only the named replacement can
   * accept, preventing a mistyped address from taking the role.
   */
  rotate_ally_accept: (
    { new_ally }: { new_ally: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a rotate_ally_cancel transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Cancel a pending ally replacement.
   */
  rotate_ally_cancel: (
    { admin }: { admin: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a execute_distribution transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Execute the approved payout for a cycle, honoring each holder's
   * settlement-currency preference.
   *
   * Both signers must authorize the execution because they also carry the
   * price-guard responsibility: `min_eurc_per_usdc` is the minimum exchange
   * rate (scaled by `RATE_DENOMINATOR`) at which EURC-preference shares may
   * be converted. This bound is deliberately supplied per cycle by the same
   * dual signature that approves `total_income`, rather than being a static
   * init-time slippage tolerance: without an oracle there is no on-chain
   * reference rate to apply a tolerance against, and tying the floor to the
   * accountable signers means only joint operator+ally action can move the
   * effective price while every EURC-opted holder of that cycle is protected
   * by the venue-enforced `amount_out_min`. The router rejects the leg before
   * moving any tokens when the pool cannot satisfy the bound, and this
   * contract re-verifies the delivered amount defensively afterwards.
   *
   * Failure isolation: a rejected swap leg (illiquidity, slippage breach,
   * venue
   */
  execute_distribution: (
    {
      operator,
      ally,
      cycle_id,
      min_eurc_per_usdc,
    }: {
      operator: string;
      ally: string;
      cycle_id: string;
      min_eurc_per_usdc: i128;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<DistributionSummary>>;

  /**
   * Construct and simulate a get_withheld_balance transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the USDC reserved in this contract for a holder whose EURC swap
   * leg failed and who has not yet claimed it. Zero means nothing is owed.
   */
  get_withheld_balance: (
    { holder }: { holder: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<i128>>;

  /**
   * Construct and simulate a transfer_admin_start transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Begin transferring admin to a new address.
   *
   * Two-step, following the same pattern as `defi-rwa`'s
   * `AdminControl::transfer_admin_start` (see
   * docs/operations/runbook-role-management.md). The current admin keeps
   * full control until `new_admin` calls `transfer_admin_accept`, so a
   * mistyped or unreachable new admin can never lock the contract out.
   * Not blocked by `pause`: admin recovery must keep working while paused.
   *
   * Deliberately gated by the admin alone, not by the operator+ally
   * two-signer model used for `record_evidence`, `execute_distribution`,
   * and `exit`. Reasoning recorded in docs/strategy/decision-log.md: the
   * admin key is Akkuea's own platform key, distinct from the operator and
   * ally business roles, and requiring the ally's co-signature would let
   * an unresponsive or adversarial ally block Akkuea's ability to recover
   * from a lost or compromised admin key, which is exactly the failure
   * mode this feature exists to close.
   */
  transfer_admin_start: (
    { caller, new_admin }: { caller: string; new_admin: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a eurc_swap_path_status transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Report the live EURC settlement configuration. Returns `None` before
   * initialization; after initialization the dashboard reads the actual
   * router and asset addresses instead of a hardcoded marker string.
   */
  eurc_swap_path_status: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<EurcSwapPathStatus>>>;

  /**
   * Construct and simulate a get_holder_settlement transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return one holder's persisted settlement outcome for a cycle.
   *
   * This is the authoritative answer to "what did this investor actually
   * receive, and in which currency, for this cycle": the currency paid, the
   * delivered amount, and whether the share is still withheld. Read from
   * stored state, never recomputed from the holder's current balance, which
   * could have changed since the cycle ran.
   */
  get_holder_settlement: (
    { cycle_id, holder }: { cycle_id: string; holder: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<HolderSettlement>>>;

  /**
   * Construct and simulate a pending_fee_recipient transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_fee_recipient: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<string>>>;

  /**
   * Construct and simulate a rotate_operator_start transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Begin replacing the operator. The admin is the recovery authority, so
   * the current operator does not need to co-sign a lost-key recovery.
   * Rotation remains available while paused, but not after terminal exit.
   */
  rotate_operator_start: (
    { admin, new_operator }: { admin: string; new_operator: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a transfer_admin_accept transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Accept a pending admin transfer. Must be signed by the address named
   * in `transfer_admin_start`. The old admin loses every privilege the
   * instant this call succeeds, since `require_admin` compares against the
   * single stored admin address.
   */
  transfer_admin_accept: (
    { new_admin }: { new_admin: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a transfer_admin_cancel transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Cancel a pending admin transfer before it is accepted. Only the
   * current admin can cancel.
   */
  transfer_admin_cancel: (
    { caller }: { caller: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a rotate_operator_accept transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Accept a pending operator replacement. Only the named replacement can
   * accept, preventing a mistyped address from taking the role.
   */
  rotate_operator_accept: (
    { new_operator }: { new_operator: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a rotate_operator_cancel transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Cancel a pending operator replacement. Only the current admin can
   * cancel, and cancellation remains available while the contract is
   * paused.
   */
  rotate_operator_cancel: (
    { admin }: { admin: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a total_withheld_balance transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the total USDC reserved for every holder across all cycles.
   *
   * Exposed so an auditor can reconcile the contract's USDC balance against
   * the sum of outstanding holder claims without scanning every holder.
   */
  total_withheld_balance: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<i128>>;

  /**
   * Return the total unreleased rounding dust accumulated across all distribution cycles.
   */
  total_dust: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>;

  /**
   * Release accumulated rounding dust to the stored platform fee recipient.
   */
  release_dust: (
    {
      operator,
      ally,
      amount,
    }: {
      operator: string;
      ally: string;
      amount: i128;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<i128>>;

  /**
   * Construct and simulate a get_currency_preference transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return a holder's settlement-currency preference; defaults to USDC.
   */
  get_currency_preference: (
    { holder }: { holder: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Currency>>;

  /**
   * Construct and simulate a set_currency_preference transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Set or update the caller's own settlement-currency preference.
   *
   * Self-serve: gated by `require_auth` to the holder's own address, and
   * restricted to addresses approved on the pilot whitelist.
   */
  set_currency_preference: (
    { holder, currency }: { holder: string; currency: Currency },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a get_distribution_summary transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return a cycle's persisted distribution summary, if it has distributed.
   *
   * Read from the cycle's stored record rather than from the `dist` event,
   * so a client can still show fee, currency totals, and failed-leg totals
   * after the RPC's event retention window has passed.
   */
  get_distribution_summary: (
    { cycle_id }: { cycle_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<DistributionSummary>>>;

  /**
   * Construct and simulate a rotate_fee_recipient_start transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Begin replacing the platform fee recipient. This uses the same
   * two-step flow as signer rotation so a typo cannot redirect fees.
   */
  rotate_fee_recipient_start: (
    { admin, new_recipient }: { admin: string; new_recipient: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a rotate_fee_recipient_accept transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Accept a pending platform fee recipient replacement.
   */
  rotate_fee_recipient_accept: (
    { new_recipient }: { new_recipient: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a rotate_fee_recipient_cancel transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Cancel a pending platform fee recipient replacement.
   */
  rotate_fee_recipient_cancel: (
    { admin }: { admin: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;
}
export class PilotPayoutSplitClient extends ContractClient {
  static override async deploy<T = PilotPayoutSplitClient>(
    /** Options for initializing a PilotPayoutSplitClient as well as for calling a method, with extras specific to deploying. */
    options: MethodOptions &
      Omit<ContractClientOptions, "contractId"> & {
        /** The hash of the Wasm blob, which must already be installed on-chain. */
        wasmHash: Buffer | string;
        /** Salt used to generate the contract's ID. Passed through to {@link Operation.createCustomContract}. Default: random. */
        salt?: Buffer | Uint8Array;
        /** The format used to decode `wasmHash`, if it's provided as a string. */
        format?: "hex" | "base64";
      },
  ): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy(null, options);
  }
  constructor(public override readonly options: ContractClientOptions) {
    super(
      new ContractSpec([
        "AAAAAgAAAIhTZXR0bGVtZW50IGN1cnJlbmN5IGNob3NlbiBieSBhIHRva2VuIGhvbGRlci4gQWJzZW5jZSBvZiBhIHN0b3JlZApwcmVmZXJlbmNlIHJlc29sdmVzIHRvIGBVc2RjYCwgc28gcHJlLWV4aXN0aW5nIGhvbGRlcnMgYXJlIHVuYWZmZWN0ZWQuAAAAAAAAAAhDdXJyZW5jeQAAAAIAAAAAAAAAAAAAAARVc2RjAAAAAAAAAAAAAAAERXVyYw==",
        "AAAAAQAAARREdXJhYmxlIG9uLWNoYWluIHJlY29yZCBvZiBhIHBlcm1hbmVudCBhbGx5L3Byb3BlcnR5IGV4aXQuIFdyaXR0ZW4gZXhhY3RseQpvbmNlIGJ5IGBleGl0YCBhbmQgbmV2ZXIgcmVtb3ZlZDogaXQgaXMgdGhlIHRlcm1pbmFsIGNvdW50ZXJwYXJ0IHRvIHRoZQpyZXZlcnNpYmxlIGBwYXVzZWAgZmxhZywgbGV0dGluZyBhIGNsaWVudCBkaXN0aW5ndWlzaCAidGVtcG9yYXJpbHkgcGF1c2VkIgpmcm9tICJ0aGlzIHBpbG90IGlzIG92ZXIiIHdpdGhvdXQgYW55IG9mZi1jaGFpbiBzdGF0ZS4AAAAAAAAACkV4aXRSZWNvcmQAAAAAAAIAAAAqTGVkZ2VyIHRpbWVzdGFtcCBvZiB0aGUgYGV4aXRgIGludm9jYXRpb24uAAAAAAACYXQAAAAAAAYAAAEKRnJlZS10ZXh0IHJlYXNvbiBzdXBwbGllZCBieSB0aGUgdHdvIHNpZ25pbmcgcGFydGllcy4gRGVsaWJlcmF0ZWx5IGEKc3RyaW5nIHJhdGhlciB0aGFuIGFuIGVudW0gb3IgaGFzaC1wbHVzLW9mZi1jaGFpbi1saW5rIHNvIHRoZSBkYXNoYm9hcmQKY2FuIHJlbmRlciB3aHkgdGhlIGV4aXQgaGFwcGVuZWQgZGlyZWN0bHkgZnJvbSBvbi1jaGFpbiBzdGF0ZSAoc2VlCmRvY3Mvc3RyYXRlZ3kvZGVjaXNpb24tbG9nLm1kIGZvciB0aGUgcmVjb3JkZWQgcmF0aW9uYWxlKS4AAAAAAAZyZWFzb24AAAAAABA=",
        "AAAAAQAAAAAAAAAAAAAADEhvbGRlclBheW91dAAAAAIAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAGaG9sZGVyAAAAAAAT",
        "AAAAAgAAAEdSb2xlIHdob3NlIGFkZHJlc3MgY2FuIGJlIHJvdGF0ZWQgYnkgdGhlIGFkbWluIHRocm91Z2ggYSB0d28tc3RlcCBmbG93LgAAAAAAAAAADFJvdGF0aW9uUm9sZQAAAAMAAAAAAAAAAAAAAAhPcGVyYXRvcgAAAAAAAAAAAAAABEFsbHkAAAAAAAAAAAAAABRQbGF0Zm9ybUZlZVJlY2lwaWVudA==",
        "AAAAAQAAAAAAAAAAAAAADkV2aWRlbmNlUmVjb3JkAAAAAAANAAAAAAAAAAhjeWNsZV9pZAAAABAAAAAAAAAAC2Rpc3RyaWJ1dGVkAAAAAAEAAADZTGVkZ2VyIHRpbWVzdGFtcCB0aGUgcGF5b3V0IGV4ZWN1dGVkLiBaZXJvIHVudGlsIGl0IGRvZXMuCgpTdG9yZWQgb24gdGhlIHJlY29yZCByYXRoZXIgdGhhbiBsZWZ0IHRvIGV2ZW50cywgYmVjYXVzZSBhbiBpbnZlc3RvcgpqdWRnaW5nIG9uLXRpbWUgYWdhaW5zdCBsYXRlIG5lZWRzIHRoaXMgZmFjdCB0byBvdXRsaXZlIHRoZSBSUEMncyBldmVudApyZXRlbnRpb24gd2luZG93LgAAAAAAAA5kaXN0cmlidXRlZF9hdAAAAAAABgAAAetUaGUgY3ljbGUncyBwYXlvdXQgc3VtbWFyeSwgd3JpdHRlbiB3aGVuIHRoZSBkaXN0cmlidXRpb24gZXhlY3V0ZXMuCgpBbGwtemVybyAod2l0aCB0aGlzIGN5Y2xlJ3MgaWQpIHVudGlsIHRoZW47IGBkaXN0cmlidXRlZGAgaXMgdGhlIGZsYWcKdGhhdCBzYXlzIHdoZXRoZXIgaXQgaXMgcmVhbC4gU3RvcmVkIGlubGluZSByYXRoZXIgdGhhbiBhcyBhbgpgT3B0aW9uPERpc3RyaWJ1dGlvblN1bW1hcnk+YCBiZWNhdXNlIHRoZSBjb250cmFjdHR5cGUgWERSIGRlcml2ZSBkb2VzCm5vdCBzdXBwb3J0IGBPcHRpb248VURUPmAgc3RydWN0IGZpZWxkcywgYW5kIGNhcnJpZWQgb24gdGhpcyByZWNvcmQKcmF0aGVyIHRoYW4gdW5kZXIgYSBzZWNvbmQga2V5IHNvIGEgdGVuLWhvbGRlciBkaXN0cmlidXRpb24gc3RheXMgaW5zaWRlCnRoZSBuZXR3b3JrJ3MgZm9vdHByaW50IGxpbWl0IHdoaWxlIHRoZSBmYWN0cyBzdGlsbCBvdXRsaXZlIHRoZSBlbWl0dGVkCmV2ZW50LgAAAAAMZGlzdHJpYnV0aW9uAAAH0AAAABNEaXN0cmlidXRpb25TdW1tYXJ5AAAAAAAAAAANZXZpZGVuY2VfaGFzaAAAAAAAAA4AAAAAAAAADWV2aWRlbmNlX2xpbmsAAAAAAAAQAAAAAAAAAAtyZWNvcmRlZF9hdAAAAAAGAAAAQk9wZXJhdG9yJ3Mgc3RhdGVkIHJlYXNvbiBvbiByZWplY3Rpb24gb3IgZGlzcHV0ZS4gRW1wdHkgb3RoZXJ3aXNlLgAAAAAADXJldmlld19yZWFzb24AAAAAAAAQAAAAQUxlZGdlciB0aW1lc3RhbXAgdGhlIG9wZXJhdG9yIHJldmlld2VkIGl0LiBaZXJvIHdoaWxlIHVucmV2aWV3ZWQuAAAAAAAAC3Jldmlld2VkX2F0AAAAAAYAAAEKV2hhdCBlYWNoIGhvbGRlciBhY3R1YWxseSByZWNlaXZlZCBmb3IgdGhpcyBjeWNsZSwgb3Igd2h5IHRoZWlyIHNoYXJlCndhcyB3aXRoaGVsZCwgd3JpdHRlbiBhbG9uZ3NpZGUgdGhlIGRpc3RyaWJ1dGlvbi4gRW1wdHkgdW50aWwgdGhlIGN5Y2xlCmRpc3RyaWJ1dGVzLiBFdmVyeSBhbW91bnQgaGVyZSBpcyB3aGF0IHRoZSBjb250cmFjdCB0cmFuc2ZlcnJlZCwgbmV2ZXIKYSBjbGllbnQtc2lkZSByZWNvbXB1dGF0aW9uIHRoYXQgY291bGQgZHJpZnQgZnJvbSBpdC4AAAAAAAtzZXR0bGVtZW50cwAAAAPqAAAH0AAAABBIb2xkZXJTZXR0bGVtZW50AAAANFdoZXJlIHRoaXMgY3ljbGUgc2l0cyBpbiB0aGUgaHVtYW4gcmV2aWV3IGxpZmVjeWNsZS4AAAAGc3RhdHVzAAAAAAfQAAAADkV2aWRlbmNlU3RhdHVzAAAAAAAxTGVkZ2VyIHRpbWVzdGFtcCB0aGUgYWxseSBzdWJtaXR0ZWQgdGhlIGV2aWRlbmNlLgAAAAAAAAxzdWJtaXR0ZWRfYXQAAAAGAAAAAAAAAAx0b3RhbF9pbmNvbWUAAAAL",
        "AAAAAgAAAQhIdW1hbiByZXZpZXcgbGlmZWN5Y2xlIG9mIGEgY3ljbGUncyBpbmNvbWUgZXZpZGVuY2UuCgpUaGUgcGlsb3QncyBjcmVkaWJpbGl0eSBhcmd1bWVudCByZXN0cyBvbiBhbiBpbnZlc3RvciBiZWluZyBhYmxlIHRvIHNlZSB0aGF0CmEgcmVhbCBwZXJzb24gcmV2aWV3ZWQgdGhlIGFsbHkncyBldmlkZW5jZSwgc28gZXZlcnkgdHJhbnNpdGlvbiBoZXJlIGlzIGFuCm9uLWNoYWluIGZhY3Qgd2l0aCBpdHMgb3duIGV2ZW50LCBub3QgYSBjbGllbnQtc2lkZSBsYWJlbC4AAAAAAAAADkV2aWRlbmNlU3RhdHVzAAAAAAAFAAAAAAAAAD9UaGUgYWxseSBzdWJtaXR0ZWQgZXZpZGVuY2UgYW5kIGl0IGlzIHdhaXRpbmcgZm9yIHRoZSBvcGVyYXRvci4AAAAACVN1Ym1pdHRlZAAAAAAAAAAAAAAyVGhlIG9wZXJhdG9yIG9wZW5lZCB0aGUgY3ljbGUgYW5kIGlzIHJldmlld2luZyBpdC4AAAAAAAtVbmRlclJldmlldwAAAAAAAAAAPVRoZSBvcGVyYXRvciBhcHByb3ZlZCB0aGUgZXZpZGVuY2UuIERpc3RyaWJ1dGlvbiBjYW4gZXhlY3V0ZS4AAAAAAAAIQXBwcm92ZWQAAAAAAAAAPlRoZSBvcGVyYXRvciByZWplY3RlZCB0aGUgZXZpZGVuY2UuIFRoZSBhbGx5IG1heSBzdWJtaXQgYWdhaW4uAAAAAAAIUmVqZWN0ZWQAAAAAAAAAQVRoZSBhZG1pbiBvciBvcGVyYXRvciBmbGFnZ2VkIGEgZGlzcHV0ZS4gRGlzdHJpYnV0aW9uIGlzIGJsb2NrZWQuAAAAAAAACERpc3B1dGVk",
        "AAAAAQAAAUFEdXJhYmxlLCBwZXItY3ljbGUgcmVjb3JkIG9mIHdoYXQgb25lIGhvbGRlciBhY3R1YWxseSByZWNlaXZlZC4KCldyaXR0ZW4gZHVyaW5nIGBleGVjdXRlX2Rpc3RyaWJ1dGlvbmAgYW5kIG5ldmVyIGRlcml2ZWQgb2ZmLWNoYWluLCBzbyBhbgppbnZlc3RvcidzIHBheW91dCBoaXN0b3J5IHN1cnZpdmVzIHRoZSBSUEMgZXZlbnQgcmV0ZW50aW9uIHdpbmRvdyBhbmQgaXMKYWx3YXlzIHRoZSBhbW91bnQgdGhlIGNvbnRyYWN0IGFjdHVhbGx5IHRyYW5zZmVycmVkLCBub3QgYSBjbGllbnQtc2lkZQpyZWNvbXB1dGF0aW9uIHRoYXQgY291bGQgZHJpZnQgZnJvbSBpdC4AAAAAAAAAAAAAEEhvbGRlclNldHRsZW1lbnQAAAAGAAAAekFtb3VudCBkZWxpdmVyZWQgdG8gdGhlIGhvbGRlciwgZGVub21pbmF0ZWQgaW4gYGN1cnJlbmN5YC4gWmVybyB3aGVuIHRoZQpzaGFyZSB3YXMgd2l0aGhlbGQgYW5kIHJlbWFpbnMgY2xhaW1hYmxlIGluIFVTREMuAAAAAAAGYW1vdW50AAAAAAALAAAAjUN1cnJlbmN5IHRoZSBob2xkZXIgd2FzIGFjdHVhbGx5IHNldHRsZWQgaW4uIE9uIGEgZmFpbGVkIEVVUkMgc3dhcCBsZWcKdGhpcyByZWNvcmRzIHRoZSBpbnRlbmRlZCBjdXJyZW5jeSAoRVVSQykgYWxvbmdzaWRlIGB3aXRoaGVsZCA9IHRydWVgLgAAAAAAAAhjdXJyZW5jeQAAB9AAAAAIQ3VycmVuY3kAAAAAAAAACGN5Y2xlX2lkAAAAEAAAAAAAAAAGaG9sZGVyAAAAAAATAAAAR1RoZSBob2xkZXIncyBwcm8tcmF0YSBVU0RDIHNoYXJlIGZvciB0aGlzIGN5Y2xlLCBiZWZvcmUgYW55IGNvbnZlcnNpb24uAAAAAAp1c2RjX3NoYXJlAAAAAAALAAAAdlRydWUgd2hlbiB0aGUgRVVSQyBsZWcgZmFpbGVkOiBgdXNkY19zaGFyZWAgVVNEQyBpcyByZXNlcnZlZCBpbiB0aGlzCmNvbnRyYWN0IGFuZCByZWxlYXNhYmxlIHRocm91Z2ggYGNsYWltX3dpdGhoZWxkYC4AAAAAAAh3aXRoaGVsZAAAAAE=",
        "AAAAAQAAAEpDdXJyZW50IHBheW91dCBjb25maWd1cmF0aW9uLCByZWFkIGZyb20gdGhlIGV4aXN0aW5nIGFkZHJlc3Mgc3RvcmFnZSBrZXlzLgAAAAAAAAAAABFQYXlvdXRTcGxpdENvbmZpZwAAAAAAAAkAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAEYWxseQAAABMAAAAAAAAACmV1cmNfdG9rZW4AAAAAABMAAAAAAAAADGluY29tZV90b2tlbgAAABMAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAAWcGxhdGZvcm1fZmVlX3JlY2lwaWVudAAAAAAAEwAAAAAAAAALc3dhcF9yb3V0ZXIAAAAAEwAAAAAAAAAKdXNkY190b2tlbgAAAAAAEwAAAAAAAAAJd2hpdGVsaXN0AAAAAAAAEw==",
        "AAAAAQAAAMNPbi1jaGFpbiByZWNvcmQgb2Ygb25lIHJlamVjdGVkIHN3YXAgbGVnLiBQZXJzaXN0ZWQgcGVyIGN5Y2xlIHNvIGEgcmVqZWN0ZWQKcGF5b3V0IGlzIGF1ZGl0YWJsZSBpbnN0ZWFkIG9mIHNpbGVudDsgdGhlIGNvcnJlc3BvbmRpbmcgVVNEQyBzdGF5cyBpbiB0aGlzCmNvbnRyYWN0LCByZXNlcnZlZCBmb3IgdGhlIGFmZmVjdGVkIGhvbGRlci4AAAAAAAAAABFTd2FwRmFpbHVyZVJlY29yZAAAAAAAAAMAAAAAAAAAC2Ftb3VudF91c2RjAAAAAAsAAAAAAAAABmhvbGRlcgAAAAAAEwAAAD9gUGF5b3V0RXJyb3JgIGRpc2NyaW1pbmFudCBkZXNjcmliaW5nIHdoeSB0aGUgbGVnIHdhcyByZWplY3RlZC4AAAAAC3JlYXNvbl9jb2RlAAAAAAQ=",
        "AAAAAQAAAHxMaXZlIEVVUkMgc2V0dGxlbWVudCBjb25maWd1cmF0aW9uIHJlcG9ydGVkIHRvIHRoZSBkYXNoYm9hcmQuIFJlcGxhY2VzIHRoZQpyZXRpcmVkIGhhcmRjb2RlZCBgInN0dWJiZWQtZmFzdC1mb2xsb3ciYCBtYXJrZXIuAAAAAAAAABJFdXJjU3dhcFBhdGhTdGF0dXMAAAAAAAMAAAAAAAAACmV1cmNfdG9rZW4AAAAAABMAAAAAAAAAC3N3YXBfcm91dGVyAAAAABMAAAAAAAAACnVzZGNfdG9rZW4AAAAAABM=",
        "AAAAAQAAAAAAAAAAAAAAE0Rpc3RyaWJ1dGlvblN1bW1hcnkAAAAACgAAAAAAAAAIY3ljbGVfaWQAAAAQAAAAhFN1bSBvZiBwcm8tcmF0YSBzaGFyZXMgZnVsbHkgZGVsaXZlcmVkLCB3aGV0aGVyIHBhaWQgaW4gVVNEQyBkaXJlY3RseQpvciBzd2FwcGVkIGludG8gRVVSQy4gUmVqZWN0ZWQgc3dhcCBsZWdzIGFyZSBub3QgY291bnRlZCBoZXJlLgAAABFkaXN0cmlidXRlZF90b3RhbAAAAAAAAAsAAAAAAAAABGR1c3QAAAALAAAAM0VVUkMgYWN0dWFsbHkgcmVjZWl2ZWQgYWNyb3NzIHN1Y2Nlc3NmdWwgc3dhcCBsZWdzLgAAAAAWZXVyY19kaXN0cmlidXRlZF90b3RhbAAAAAAACwAAAAAAAAANaG9sZGVyX2Ftb3VudAAAAAAAAAsAAAAAAAAADGhvbGRlcl9jb3VudAAAAAQAAAAAAAAADHBsYXRmb3JtX2ZlZQAAAAsAAAA+TnVtYmVyIG9mIGhvbGRlcnMgd2hvc2UgRVVSQyBzd2FwIGxlZyB3YXMgcmVqZWN0ZWQgdGhpcyBjeWNsZS4AAAAAAAxzd2Fwc19mYWlsZWQAAAAEAAAAAAAAAAx0b3RhbF9pbmNvbWUAAAALAAAAQlVTREMgd2l0aGhlbGQgaW4gdGhpcyBjb250cmFjdCBmb3IgaG9sZGVycyB3aG9zZSBzd2FwIGxlZ3MgZmFpbGVkLgAAAAAAGnVuZGlzdHJpYnV0ZWRfZmFpbGVkX3N3YXBzAAAAAAAL",
        "AAAAAAAABABQZXJtYW5lbnRseSB0ZXJtaW5hdGUgdGhlIGFsbHkvcHJvcGVydHkgcmVsYXRpb25zaGlwLgoKT25lLXdheSBhbmQgaXJyZXZlcnNpYmxlOiBvbmNlIGNhbGxlZCwgYHJlY29yZF9ldmlkZW5jZWAgYW5kCmBleGVjdXRlX2Rpc3RyaWJ1dGlvbmAgcmVqZWN0IGV2ZXJ5IHN1YnNlcXVlbnQgaW52b2NhdGlvbiB3aXRoCmBQYXlvdXRFcnJvcjo6Q29udHJhY3RFeGl0ZWRgLCBhbmQgbm8gdW4tZXhpdCBvciByZXZlcnNhbCBmdW5jdGlvbgpleGlzdHMuIFRoaXMgaXMgZGVsaWJlcmF0ZWx5IGEgc2VwYXJhdGUgZ2F0ZSBmcm9tIGBwYXVzZWAvYHVucGF1c2VgOgpwYXVzZSBpcyByZXZlcnNpYmxlIGFuZCBvcGVyYXRpb25hbCwgZXhpdCBpcyB0ZXJtaW5hbCBhbmQgZmFjdHVhbCwgc28gYQpjbGllbnQgY2FuIGFsd2F5cyB0ZWxsICJ0ZW1wb3JhcmlseSBwYXVzZWQiIGZyb20gInRoaXMgcGlsb3QgaXMgb3Zlci4iCgpHYXRlZCBieSB0aGUgc2FtZSB0d28tc2lnbmVyIGF1dGhvcml6YXRpb24gYXMKYGV4ZWN1dGVfZGlzdHJpYnV0aW9uYDogYm90aCBgb3BlcmF0b3JgIGFuZCBgYWxseWAgbXVzdCBhdXRob3JpemUgdGhlCnNhbWUgaW52b2NhdGlvbiwgc2luY2UgZW5kaW5nIHRoZSByZWxhdGlvbnNoaXAgaXMgYXQgbGVhc3QgYXMKY29uc2VxdWVudGlhbCBhcyBhcHByb3ZpbmcgYSBkaXN0cmlidXRpb24uIFRoZSBgcmVhc29uYCBpcyBzdG9yZWQgYW5kCmV4cG9zZWQgb24tY2hhaW4gdmlhIGBleGl0X3N0YXR1c2Agc28gYSBjbGllbnQgY2FuIHJlbmRlciB3aHkgYW5kIHdoZW4KdGhlIGV4aXQgaGFwcGVuZWQgd2l0aG91dCBhbnkgb2ZmLWNoYWluIHN0YXRlLgoKVGhpcyBmdW5jdGlvbiByZWNvcmRzIHRoZSBmYWN0IG9mIGV4aXQgb25seS4gSXQgZG9lcyBub3QgYXR0ZW1wdCBhbnkKZnVuZC1yZWNvdmVyeSwgcmVmdW5kLCBwcm8tcmF0YSB1bndpbmQsIG9yIGxlZ2FsIHdpbmQtZG93biBsb2dpYzogd2hhdApoYXBwZW5zIHRvIGFscmVhZHktY29sbGVjdGVkIG9yIGZ1dHVyZSBmdW5kcyBpcyBhbiBvcGVuIHByAAAABGV4aXQAAAADAAAAAAAAAAhvcGVyYXRvcgAAABMAAAAAAAAABGFsbHkAAAATAAAAAAAAAAZyZWFzb24AAAAAABAAAAAA",
        "AAAAAAAAAElQYXVzZSBldmlkZW5jZSByZWNvcmRpbmcsIHByZWZlcmVuY2UgY2hhbmdlcywgYW5kIGRpc3RyaWJ1dGlvbiBleGVjdXRpb24uAAAAAAAABXBhdXNlAAAAAAAAAQAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAA==",
        "AAAAAAAAAIxSZWFkIHRoZSBjdXJyZW50IGNvbmZpZ3VyYXRpb24gd2l0aG91dCBhdXRob3JpemF0aW9uLCBpbmNsdWRpbmcgd2hpbGUKcGF1c2VkIG9yIGFmdGVyIGV4aXQuIFBlbmRpbmcgcm90YXRpb25zIGRvIG5vdCBjaGFuZ2UgdGhlc2UgYWRkcmVzc2VzLgAAAAZjb25maWcAAAAAAAAAAAABAAAH0AAAABFQYXlvdXRTcGxpdENvbmZpZwAAAA==",
        "AAAAAAAAAEpSZXN1bWUgZXZpZGVuY2UgcmVjb3JkaW5nLCBwcmVmZXJlbmNlIGNoYW5nZXMsIGFuZCBkaXN0cmlidXRpb24gZXhlY3V0aW9uLgAAAAAAB3VucGF1c2UAAAAAAQAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAA==",
        "AAAAAAAAACZSZXR1cm4gd2hldGhlciB0aGUgY29udHJhY3QgaXMgcGF1c2VkLgAAAAAACWlzX3BhdXNlZAAAAAAAAAAAAAABAAAAAQ==",
        "AAAAAAAAAFVSZXR1cm4gdGhlIHRvdGFsIHVucmVsZWFzZWQgcm91bmRpbmcgZHVzdCBhY2N1bXVsYXRlZCBhY3Jvc3MgYWxsIGRpc3RyaWJ1dGlvbiBjeWNsZXMuAAAAAAAACnRvdGFsX2R1c3QAAAAAAAAAAAABAAAACw==",
        "AAAAAAAAAP9SZXR1cm4gdGhlIHRlcm1pbmFsIGV4aXQgcmVjb3JkLCBvciBgTm9uZWAgd2hpbGUgdGhlIHBpbG90IGlzIGFjdGl2ZS4KClJlYWQtb25seSBhbmQgc2VsZi1jb250YWluZWQ6IGEgY2xpZW50IG5lZWRzIG5vIGNyb3NzLWNvbnRyYWN0IGNhbGwgYW5kCm5vIG9mZi1jaGFpbiBzdGF0ZSB0byBkaXN0aW5ndWlzaCAibm90IGV4aXRlZCIgKE5vbmUpIGZyb20gYSBwZXJtYW5lbnQKZXhpdCAodGhlIHJlY29yZGVkIHJlYXNvbiBhbmQgdGltZXN0YW1wKS4AAAAAC2V4aXRfc3RhdHVzAAAAAAAAAAABAAAD6AAAB9AAAAAKRXhpdFJlY29yZAAA",
        "AAAAAAAAAqhGbGFnIGEgY3ljbGUgYXMgZGlzcHV0ZWQuIENhbGxhYmxlIGJ5IHRoZSBhZG1pbiBvciB0aGUgb3BlcmF0b3IuCgpBbnkgY3ljbGUgdGhhdCBoYXMgbm90IGJlZW4gZGlzdHJpYnV0ZWQgY2FuIGJlIGRpc3B1dGVkLCBpbmNsdWRpbmcgb25lCmFscmVhZHkgZGlzcHV0ZWQgKHRoZSBuZXdlciByZWFzb24gcmVwbGFjZXMgdGhlIG9sZGVyIG9uZSkuIEEgZGlzcHV0ZWQKY3ljbGUgY2Fubm90IGJlIGRpc3RyaWJ1dGVkIHVudGlsIHRoZSBhbGx5IHJlc3VibWl0cyBpdCB1bmRlciB0aGUgc2FtZQpgY3ljbGVfaWRgIHRocm91Z2ggYHN1Ym1pdF9ldmlkZW5jZWAgYW5kIHRoZSBvcGVyYXRvciByZXZpZXdzIGFuZAphcHByb3ZlcyBpdCBhZ2Fpbi4gSXQgY291bnRzIGFnYWluc3QgdGhlIGFsbHkgaW4gdGhlIGludmVzdG9yIHRpbWVsaW5lLgoKUmVqZWN0ZWQgYWZ0ZXIgYGV4aXRgLCBsaWtlIGV2ZXJ5IG90aGVyIGV2aWRlbmNlIGFjdGlvbi4gRGVsaWJlcmF0ZWx5Cm5vdCBibG9ja2VkIGJ5IGBwYXVzZWA6IGEgZGlzcHV0ZSBjYW4gb25seSBzdG9wIG1vbmV5IGZyb20gbW92aW5nLCBzbwp0aGUgYWRtaW4gb3Igb3BlcmF0b3IgbXVzdCBiZSBhYmxlIHRvIGZyZWV6ZSBhIHN1c3BpY2lvdXMgY3ljbGUgd2hpbGUKYW4gaW5jaWRlbnQgaXMgdW5kZXIgcmV2aWV3LCBiZWZvcmUgYW55b25lIHVucGF1c2VzLgAAAAxmbGFnX2Rpc3B1dGUAAAADAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAACGN5Y2xlX2lkAAAAEAAAAAAAAAAGcmVhc29uAAAAAAAQAAAAAA==",
        "AAAAAAAAADJSZXR1cm4gYW4gZXZpZGVuY2UgcmVjb3JkIGZvciBhIGN5Y2xlLCBpZiBwcmVzZW50LgAAAAAADGdldF9ldmlkZW5jZQAAAAEAAAAAAAAACGN5Y2xlX2lkAAAAEAAAAAEAAAPoAAAH0AAAAA5FdmlkZW5jZVJlY29yZAAA",
        "AAAAAAAAAAAAAAAMcGVuZGluZ19hbGx5AAAAAAAAAAEAAAPoAAAAEw==",
        "AAAAAAAAAjhSZWxlYXNlIGFjY3VtdWxhdGVkIHJvdW5kaW5nIGR1c3QgdG8gdGhlIHN0b3JlZCBwbGF0Zm9ybSBmZWUgcmVjaXBpZW50LgoKR2F0ZWQgYnkgdGhlIHR3by1zaWduZXIgYXV0aG9yaXphdGlvbiAob3BlcmF0b3IgYW5kIGFsbHkpIHRvIG1haW50YWluCm11dHVhbCBvdmVyc2lnaHQgb24gYWxsIGZ1bmQgbW92ZW1lbnRzLiBQYXlzIGRpcmVjdGx5IHRvIHRoZSBzdG9yZWQKYFBsYXRmb3JtRmVlUmVjaXBpZW50YCwgcHJldmVudGluZyByZWNpcGllbnQgcmVkaXJlY3Rpb24uCgpEZWxpYmVyYXRlbHkgTk9UIGdhdGVkIGJ5IGBleGl0YDogYWxsb3dzIHJlbGVhc2luZyBhY2N1bXVsYXRlZCBkdXN0IGV2ZW4KYWZ0ZXIgdGhlIHBpbG90IHRlcm1pbmF0ZXMsIHByZXZlbnRpbmcgdGVybWluYWwgZnVuZHMgc3RyYW5kaW5nLgoKQ2hlY2tlZCBhcml0aG1ldGljIGVuc3VyZXMgdGhlIHJlbGVhc2UgYW1vdW50IGNhbm5vdCBleGNlZWQgYHRvdGFsX2R1c3RgLApjYW5ub3QgYmUgcmVsZWFzZWQgdHdpY2UsIGFuZCBjYW5ub3QgZW5jcm9hY2ggdXBvbiBmdW5kcyByZXNlcnZlZCBpbgpgVG90YWxXaXRoaGVsZGAuAAAADHJlbGVhc2VfZHVzdAAAAAMAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAAEYWxseQAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAAL",
        "AAAAAAAAALdNb3ZlIGEgc3VibWl0dGVkIGN5Y2xlIGludG8gYFVuZGVyUmV2aWV3YC4KClRoaXMgZXhpc3RzIHNvIGFuIGFsbHkgY2FuIHNlZSB0aGF0IHRoZWlyIHN1Ym1pc3Npb24gd2FzIGFjdHVhbGx5IHBpY2tlZAp1cCwgaW5zdGVhZCBvZiBzdGFyaW5nIGF0IGFuIHVuY2hhbmdlZCBgU3VibWl0dGVkYCBiYWRnZSBmb3IgZGF5cy4AAAAADHN0YXJ0X3JldmlldwAAAAIAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAAIY3ljbGVfaWQAAAAQAAAAAA==",
        "AAAAAAAAATRJbml0aWFsaXplIHBheW91dCBjb25maWd1cmF0aW9uIGF0b21pY2FsbHkgYXQgZGVwbG95bWVudCwgaW5jbHVkaW5nIHRoZQp0d28gcmVxdWlyZWQgZXZpZGVuY2UgYXBwcm92ZXJzLgoKYGV1cmNfdG9rZW5gIGlzIHRoZSBFVVJDIGFzc2V0IGNvbnRyYWN0IG9mZmVyZWQgYXMgc2V0dGxlbWVudCBhbHRlcm5hdGl2ZQphbmQgYHN3YXBfcm91dGVyYCB0aGUgdmVyaWZpZWQgU29yb3N3YXAgQU1NIHJvdXRlciB1c2VkIHRvIGNvbnZlcnQgVVNEQwpzaGFyZXMgYXQgcGF5b3V0IHRpbWUuIEJvdGggYXJlIHN0b3JlZCwgbmV2ZXIgaGFyZGNvZGVkLgAAAA1fX2NvbnN0cnVjdG9yAAAAAAAACQAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAAhvcGVyYXRvcgAAABMAAAAAAAAABGFsbHkAAAATAAAAAAAAABZwbGF0Zm9ybV9mZWVfcmVjaXBpZW50AAAAAAATAAAAAAAAAAxpbmNvbWVfdG9rZW4AAAATAAAAAAAAAAl3aGl0ZWxpc3QAAAAAAAATAAAAAAAAAAp1c2RjX3Rva2VuAAAAAAATAAAAAAAAAApldXJjX3Rva2VuAAAAAAATAAAAAAAAAAtzd2FwX3JvdXRlcgAAAAATAAAAAA==",
        "AAAAAAAAADdSZXR1cm4gdGhlIHBlbmRpbmcgYWRtaW4sIGlmIGEgdHJhbnNmZXIgaXMgaW4gcHJvZ3Jlc3MuAAAAAA1wZW5kaW5nX2FkbWluAAAAAAAAAAAAAAEAAAPoAAAAEw==",
        "AAAAAAAAAp5SZWxlYXNlIFVTREMgdGhpcyBjb250cmFjdCB3aXRoaGVsZCBhZnRlciBhIGZhaWxlZCBFVVJDIHN3YXAgbGVnLgoKU2VsZi1zZXJ2ZSBhbmQgcGFpZCBpbiBVU0RDOiB0aGUgd2l0aGhlbGQgYW1vdW50IGlzIHRoZSBob2xkZXIncyBvd24KcHJvLXJhdGEgc2hhcmUgdGhhdCBuZXZlciBsZWZ0IHRoaXMgY29udHJhY3QsIHNvIGEgZmFpbGVkIHN3YXAgbGVnIGNhbgpuZXZlciBwZXJtYW5lbnRseSBzdHJhbmQgaXQuCgpEZWxpYmVyYXRlbHkgTk9UIGdhdGVkIGJ5IGBwYXVzZWAsIGBleGl0YCwgb3IgdGhlIHdoaXRlbGlzdC4gVGhvc2UgZ2F0ZXMKZXhpc3QgdG8gc3RvcCBuZXcgb2JsaWdhdGlvbnMgYmVpbmcgY3JlYXRlZDsgcmVmdXNpbmcgdG8gcmV0dXJuIG1vbmV5CnRoaXMgY29udHJhY3QgYWxyZWFkeSBob2xkcyBmb3IgaXRzIG93bmVyIHdvdWxkIHR1cm4gYW4gb3BlcmF0aW9uYWwKcGF1c2Ugb3IgYSB3aW5kLWRvd24gaW50byBhIGZ1bmQgbG9zcywgd2hpY2ggaXMgZXhhY3RseSB3aGF0IHRoZSBwaWxvdApmb3JiaWRzLiBUaGUgcmVzZXJ2ZWQgYmFsYW5jZSBpcyB6ZXJvZWQgYmVmb3JlIHRoZSB0cmFuc2Zlciwgc28gYSByZXBlYXQKb3IgcmUtZW50cmFudCBjYWxsIGlzIHJlamVjdGVkIHdpdGggYE5vdGhpbmdUb0NsYWltYCByYXRoZXIgdGhhbiBwYXlpbmcKdHdpY2UuAAAAAAAOY2xhaW1fd2l0aGhlbGQAAAAAAAEAAAAAAAAABmhvbGRlcgAAAAAAEwAAAAA=",
        "AAAAAAAAAKZSZWNvcmQgYSBtb250aGx5IGluY29tZSBldmlkZW5jZSByZWZlcmVuY2UgYW5kIGFwcHJvdmUgdGhlIGRpc3RyaWJ1dGlvbiBhbW91bnQuCgpCb3RoIGBvcGVyYXRvcmAgYW5kIGBhbGx5YCBtdXN0IHNpZ24gdGhlIHNhbWUgaW52b2NhdGlvbiB0aHJvdWdoIG5hdGl2ZSBTb3JvYmFuIGF1dGguAAAAAAAPcmVjb3JkX2V2aWRlbmNlAAAAAAYAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAAEYWxseQAAABMAAAAAAAAACGN5Y2xlX2lkAAAAEAAAAAAAAAANZXZpZGVuY2VfaGFzaAAAAAAAAA4AAAAAAAAADWV2aWRlbmNlX2xpbmsAAAAAAAAQAAAAAAAAAAx0b3RhbF9pbmNvbWUAAAALAAAAAA==",
        "AAAAAAAAAEFBcHByb3ZlIG9yIHJlamVjdCBhIGN5Y2xlJ3MgZXZpZGVuY2UsIHdpdGggYSByZWFzb24gb24gcmVqZWN0aW9uLgAAAAAAAA9yZXZpZXdfZXZpZGVuY2UAAAAABAAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAAAAAAhjeWNsZV9pZAAAABAAAAAAAAAACGFwcHJvdmVkAAAAAQAAAAAAAAAGcmVhc29uAAAAAAAQAAAAAA==",
        "AAAAAAAAAY5TdWJtaXQgYSBjeWNsZSdzIGluY29tZSBldmlkZW5jZSBmb3IgcmV2aWV3LgoKT25seSB0aGUgYWxseSBzaWducy4gVGhlIGN5Y2xlIGVudGVycyBgU3VibWl0dGVkYCBhbmQgd2FpdHMgZm9yIHRoZQpvcGVyYXRvciwgd2hpY2ggaXMgd2hhdCBtYWtlcyB0aGUgcmV2aWV3IHF1ZXVlIGFuIG9uLWNoYWluIGZhY3QgcmF0aGVyCnRoYW4gYW4gb2ZmLWNoYWluIGJvb2trZWVwaW5nIHRhYmxlLiBBIHJlamVjdGVkIG9yIGRpc3B1dGVkIGN5Y2xlIG1heSBiZQpzdWJtaXR0ZWQgYWdhaW4gdW5kZXIgdGhlIHNhbWUgYGN5Y2xlX2lkYCwgd2hpY2ggYWxzbyBlbWl0cyBgcmVzdWJtaXRgOwphbnkgb3RoZXIgZXhpc3RpbmcgY3ljbGUsIGFwcHJvdmVkIG9yIGRpc3RyaWJ1dGVkIGluY2x1ZGVkLCBtYXkgbm90LgAAAAAAD3N1Ym1pdF9ldmlkZW5jZQAAAAAFAAAAAAAAAARhbGx5AAAAEwAAAAAAAAAIY3ljbGVfaWQAAAAQAAAAAAAAAA1ldmlkZW5jZV9oYXNoAAAAAAAADgAAAAAAAAANZXZpZGVuY2VfbGluawAAAAAAABAAAAAAAAAADHRvdGFsX2luY29tZQAAAAsAAAAA",
        "AAAAAAAAAAAAAAAQcGVuZGluZ19vcGVyYXRvcgAAAAAAAAABAAAD6AAAABM=",
        "AAAAAAAAADxSZXR1cm4gdGhlIHN3YXAgbGVncyByZWplY3RlZCBkdXJpbmcgYSBjeWNsZSdzIGRpc3RyaWJ1dGlvbi4AAAARZ2V0X3N3YXBfZmFpbHVyZXMAAAAAAAABAAAAAAAAAAhjeWNsZV9pZAAAABAAAAABAAAD6gAAB9AAAAARU3dhcEZhaWx1cmVSZWNvcmQAAAA=",
        "AAAAAAAAAIBCZWdpbiByZXBsYWNpbmcgdGhlIGFsbHkuIFRoZSBhZG1pbiBpcyB0aGUgcmVjb3ZlcnkgYXV0aG9yaXR5LCBzbyB0aGUKY3VycmVudCBhbGx5IGRvZXMgbm90IG5lZWQgdG8gY28tc2lnbiBhIGxvc3Qta2V5IHJlY292ZXJ5LgAAABFyb3RhdGVfYWxseV9zdGFydAAAAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAIbmV3X2FsbHkAAAATAAAAAA==",
        "AAAAAAAAAH1BY2NlcHQgYSBwZW5kaW5nIGFsbHkgcmVwbGFjZW1lbnQuIE9ubHkgdGhlIG5hbWVkIHJlcGxhY2VtZW50IGNhbgphY2NlcHQsIHByZXZlbnRpbmcgYSBtaXN0eXBlZCBhZGRyZXNzIGZyb20gdGFraW5nIHRoZSByb2xlLgAAAAAAABJyb3RhdGVfYWxseV9hY2NlcHQAAAAAAAEAAAAAAAAACG5ld19hbGx5AAAAEwAAAAA=",
        "AAAAAAAAACJDYW5jZWwgYSBwZW5kaW5nIGFsbHkgcmVwbGFjZW1lbnQuAAAAAAAScm90YXRlX2FsbHlfY2FuY2VsAAAAAAABAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAA",
        "AAAAAAAABABFeGVjdXRlIHRoZSBhcHByb3ZlZCBwYXlvdXQgZm9yIGEgY3ljbGUsIGhvbm9yaW5nIGVhY2ggaG9sZGVyJ3MKc2V0dGxlbWVudC1jdXJyZW5jeSBwcmVmZXJlbmNlLgoKQm90aCBzaWduZXJzIG11c3QgYXV0aG9yaXplIHRoZSBleGVjdXRpb24gYmVjYXVzZSB0aGV5IGFsc28gY2FycnkgdGhlCnByaWNlLWd1YXJkIHJlc3BvbnNpYmlsaXR5OiBgbWluX2V1cmNfcGVyX3VzZGNgIGlzIHRoZSBtaW5pbXVtIGV4Y2hhbmdlCnJhdGUgKHNjYWxlZCBieSBgUkFURV9ERU5PTUlOQVRPUmApIGF0IHdoaWNoIEVVUkMtcHJlZmVyZW5jZSBzaGFyZXMgbWF5CmJlIGNvbnZlcnRlZC4gVGhpcyBib3VuZCBpcyBkZWxpYmVyYXRlbHkgc3VwcGxpZWQgcGVyIGN5Y2xlIGJ5IHRoZSBzYW1lCmR1YWwgc2lnbmF0dXJlIHRoYXQgYXBwcm92ZXMgYHRvdGFsX2luY29tZWAsIHJhdGhlciB0aGFuIGJlaW5nIGEgc3RhdGljCmluaXQtdGltZSBzbGlwcGFnZSB0b2xlcmFuY2U6IHdpdGhvdXQgYW4gb3JhY2xlIHRoZXJlIGlzIG5vIG9uLWNoYWluCnJlZmVyZW5jZSByYXRlIHRvIGFwcGx5IGEgdG9sZXJhbmNlIGFnYWluc3QsIGFuZCB0eWluZyB0aGUgZmxvb3IgdG8gdGhlCmFjY291bnRhYmxlIHNpZ25lcnMgbWVhbnMgb25seSBqb2ludCBvcGVyYXRvcithbGx5IGFjdGlvbiBjYW4gbW92ZSB0aGUKZWZmZWN0aXZlIHByaWNlIHdoaWxlIGV2ZXJ5IEVVUkMtb3B0ZWQgaG9sZGVyIG9mIHRoYXQgY3ljbGUgaXMgcHJvdGVjdGVkCmJ5IHRoZSB2ZW51ZS1lbmZvcmNlZCBgYW1vdW50X291dF9taW5gLiBUaGUgcm91dGVyIHJlamVjdHMgdGhlIGxlZyBiZWZvcmUKbW92aW5nIGFueSB0b2tlbnMgd2hlbiB0aGUgcG9vbCBjYW5ub3Qgc2F0aXNmeSB0aGUgYm91bmQsIGFuZCB0aGlzCmNvbnRyYWN0IHJlLXZlcmlmaWVzIHRoZSBkZWxpdmVyZWQgYW1vdW50IGRlZmVuc2l2ZWx5IGFmdGVyd2FyZHMuCgpGYWlsdXJlIGlzb2xhdGlvbjogYSByZWplY3RlZCBzd2FwIGxlZyAoaWxsaXF1aWRpdHksIHNsaXBwYWdlIGJyZWFjaCwKdmVudWUgAAAAFGV4ZWN1dGVfZGlzdHJpYnV0aW9uAAAABAAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAAAAAARhbGx5AAAAEwAAAAAAAAAIY3ljbGVfaWQAAAAQAAAAAAAAABFtaW5fZXVyY19wZXJfdXNkYwAAAAAAAAsAAAABAAAH0AAAABNEaXN0cmlidXRpb25TdW1tYXJ5AA==",
        "AAAAAAAAAI1SZXR1cm4gdGhlIFVTREMgcmVzZXJ2ZWQgaW4gdGhpcyBjb250cmFjdCBmb3IgYSBob2xkZXIgd2hvc2UgRVVSQyBzd2FwCmxlZyBmYWlsZWQgYW5kIHdobyBoYXMgbm90IHlldCBjbGFpbWVkIGl0LiBaZXJvIG1lYW5zIG5vdGhpbmcgaXMgb3dlZC4AAAAAAAAUZ2V0X3dpdGhoZWxkX2JhbGFuY2UAAAABAAAAAAAAAAZob2xkZXIAAAAAABMAAAABAAAACw==",
        "AAAAAAAAA59CZWdpbiB0cmFuc2ZlcnJpbmcgYWRtaW4gdG8gYSBuZXcgYWRkcmVzcy4KClR3by1zdGVwLCBmb2xsb3dpbmcgdGhlIHNhbWUgcGF0dGVybiBhcyBgZGVmaS1yd2FgJ3MKYEFkbWluQ29udHJvbDo6dHJhbnNmZXJfYWRtaW5fc3RhcnRgIChzZWUKZG9jcy9vcGVyYXRpb25zL3J1bmJvb2stcm9sZS1tYW5hZ2VtZW50Lm1kKS4gVGhlIGN1cnJlbnQgYWRtaW4ga2VlcHMKZnVsbCBjb250cm9sIHVudGlsIGBuZXdfYWRtaW5gIGNhbGxzIGB0cmFuc2Zlcl9hZG1pbl9hY2NlcHRgLCBzbyBhCm1pc3R5cGVkIG9yIHVucmVhY2hhYmxlIG5ldyBhZG1pbiBjYW4gbmV2ZXIgbG9jayB0aGUgY29udHJhY3Qgb3V0LgpOb3QgYmxvY2tlZCBieSBgcGF1c2VgOiBhZG1pbiByZWNvdmVyeSBtdXN0IGtlZXAgd29ya2luZyB3aGlsZSBwYXVzZWQuCgpEZWxpYmVyYXRlbHkgZ2F0ZWQgYnkgdGhlIGFkbWluIGFsb25lLCBub3QgYnkgdGhlIG9wZXJhdG9yK2FsbHkKdHdvLXNpZ25lciBtb2RlbCB1c2VkIGZvciBgcmVjb3JkX2V2aWRlbmNlYCwgYGV4ZWN1dGVfZGlzdHJpYnV0aW9uYCwKYW5kIGBleGl0YC4gUmVhc29uaW5nIHJlY29yZGVkIGluIGRvY3Mvc3RyYXRlZ3kvZGVjaXNpb24tbG9nLm1kOiB0aGUKYWRtaW4ga2V5IGlzIEFra3VlYSdzIG93biBwbGF0Zm9ybSBrZXksIGRpc3RpbmN0IGZyb20gdGhlIG9wZXJhdG9yIGFuZAphbGx5IGJ1c2luZXNzIHJvbGVzLCBhbmQgcmVxdWlyaW5nIHRoZSBhbGx5J3MgY28tc2lnbmF0dXJlIHdvdWxkIGxldAphbiB1bnJlc3BvbnNpdmUgb3IgYWR2ZXJzYXJpYWwgYWxseSBibG9jayBBa2t1ZWEncyBhYmlsaXR5IHRvIHJlY292ZXIKZnJvbSBhIGxvc3Qgb3IgY29tcHJvbWlzZWQgYWRtaW4ga2V5LCB3aGljaCBpcyBleGFjdGx5IHRoZSBmYWlsdXJlCm1vZGUgdGhpcyBmZWF0dXJlIGV4aXN0cyB0byBjbG9zZS4AAAAAFHRyYW5zZmVyX2FkbWluX3N0YXJ0AAAAAgAAAAAAAAAGY2FsbGVyAAAAAAATAAAAAAAAAAluZXdfYWRtaW4AAAAAAAATAAAAAA==",
        "AAAAAAAAAMlSZXBvcnQgdGhlIGxpdmUgRVVSQyBzZXR0bGVtZW50IGNvbmZpZ3VyYXRpb24uIFJldHVybnMgYE5vbmVgIGJlZm9yZQppbml0aWFsaXphdGlvbjsgYWZ0ZXIgaW5pdGlhbGl6YXRpb24gdGhlIGRhc2hib2FyZCByZWFkcyB0aGUgYWN0dWFsCnJvdXRlciBhbmQgYXNzZXQgYWRkcmVzc2VzIGluc3RlYWQgb2YgYSBoYXJkY29kZWQgbWFya2VyIHN0cmluZy4AAAAAAAAVZXVyY19zd2FwX3BhdGhfc3RhdHVzAAAAAAAAAAAAAAEAAAPoAAAH0AAAABJFdXJjU3dhcFBhdGhTdGF0dXMAAA==",
        "AAAAAAAAAYBSZXR1cm4gb25lIGhvbGRlcidzIHBlcnNpc3RlZCBzZXR0bGVtZW50IG91dGNvbWUgZm9yIGEgY3ljbGUuCgpUaGlzIGlzIHRoZSBhdXRob3JpdGF0aXZlIGFuc3dlciB0byAid2hhdCBkaWQgdGhpcyBpbnZlc3RvciBhY3R1YWxseQpyZWNlaXZlLCBhbmQgaW4gd2hpY2ggY3VycmVuY3ksIGZvciB0aGlzIGN5Y2xlIjogdGhlIGN1cnJlbmN5IHBhaWQsIHRoZQpkZWxpdmVyZWQgYW1vdW50LCBhbmQgd2hldGhlciB0aGUgc2hhcmUgaXMgc3RpbGwgd2l0aGhlbGQuIFJlYWQgZnJvbQpzdG9yZWQgc3RhdGUsIG5ldmVyIHJlY29tcHV0ZWQgZnJvbSB0aGUgaG9sZGVyJ3MgY3VycmVudCBiYWxhbmNlLCB3aGljaApjb3VsZCBoYXZlIGNoYW5nZWQgc2luY2UgdGhlIGN5Y2xlIHJhbi4AAAAVZ2V0X2hvbGRlcl9zZXR0bGVtZW50AAAAAAAAAgAAAAAAAAAIY3ljbGVfaWQAAAAQAAAAAAAAAAZob2xkZXIAAAAAABMAAAABAAAD6AAAB9AAAAAQSG9sZGVyU2V0dGxlbWVudA==",
        "AAAAAAAAAAAAAAAVcGVuZGluZ19mZWVfcmVjaXBpZW50AAAAAAAAAAAAAAEAAAPoAAAAEw==",
        "AAAAAAAAAM5CZWdpbiByZXBsYWNpbmcgdGhlIG9wZXJhdG9yLiBUaGUgYWRtaW4gaXMgdGhlIHJlY292ZXJ5IGF1dGhvcml0eSwgc28KdGhlIGN1cnJlbnQgb3BlcmF0b3IgZG9lcyBub3QgbmVlZCB0byBjby1zaWduIGEgbG9zdC1rZXkgcmVjb3ZlcnkuClJvdGF0aW9uIHJlbWFpbnMgYXZhaWxhYmxlIHdoaWxlIHBhdXNlZCwgYnV0IG5vdCBhZnRlciB0ZXJtaW5hbCBleGl0LgAAAAAAFXJvdGF0ZV9vcGVyYXRvcl9zdGFydAAAAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAMbmV3X29wZXJhdG9yAAAAEwAAAAA=",
        "AAAAAAAAAOtBY2NlcHQgYSBwZW5kaW5nIGFkbWluIHRyYW5zZmVyLiBNdXN0IGJlIHNpZ25lZCBieSB0aGUgYWRkcmVzcyBuYW1lZAppbiBgdHJhbnNmZXJfYWRtaW5fc3RhcnRgLiBUaGUgb2xkIGFkbWluIGxvc2VzIGV2ZXJ5IHByaXZpbGVnZSB0aGUKaW5zdGFudCB0aGlzIGNhbGwgc3VjY2VlZHMsIHNpbmNlIGByZXF1aXJlX2FkbWluYCBjb21wYXJlcyBhZ2FpbnN0IHRoZQpzaW5nbGUgc3RvcmVkIGFkbWluIGFkZHJlc3MuAAAAABV0cmFuc2Zlcl9hZG1pbl9hY2NlcHQAAAAAAAABAAAAAAAAAAluZXdfYWRtaW4AAAAAAAATAAAAAA==",
        "AAAAAAAAAFlDYW5jZWwgYSBwZW5kaW5nIGFkbWluIHRyYW5zZmVyIGJlZm9yZSBpdCBpcyBhY2NlcHRlZC4gT25seSB0aGUKY3VycmVudCBhZG1pbiBjYW4gY2FuY2VsLgAAAAAAABV0cmFuc2Zlcl9hZG1pbl9jYW5jZWwAAAAAAAABAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAA",
        "AAAAAAAAAIFBY2NlcHQgYSBwZW5kaW5nIG9wZXJhdG9yIHJlcGxhY2VtZW50LiBPbmx5IHRoZSBuYW1lZCByZXBsYWNlbWVudCBjYW4KYWNjZXB0LCBwcmV2ZW50aW5nIGEgbWlzdHlwZWQgYWRkcmVzcyBmcm9tIHRha2luZyB0aGUgcm9sZS4AAAAAAAAWcm90YXRlX29wZXJhdG9yX2FjY2VwdAAAAAAAAQAAAAAAAAAMbmV3X29wZXJhdG9yAAAAEwAAAAA=",
        "AAAAAAAAAIpDYW5jZWwgYSBwZW5kaW5nIG9wZXJhdG9yIHJlcGxhY2VtZW50LiBPbmx5IHRoZSBjdXJyZW50IGFkbWluIGNhbgpjYW5jZWwsIGFuZCBjYW5jZWxsYXRpb24gcmVtYWlucyBhdmFpbGFibGUgd2hpbGUgdGhlIGNvbnRyYWN0IGlzCnBhdXNlZC4AAAAAABZyb3RhdGVfb3BlcmF0b3JfY2FuY2VsAAAAAAABAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAA",
        "AAAAAAAAAM9SZXR1cm4gdGhlIHRvdGFsIFVTREMgcmVzZXJ2ZWQgZm9yIGV2ZXJ5IGhvbGRlciBhY3Jvc3MgYWxsIGN5Y2xlcy4KCkV4cG9zZWQgc28gYW4gYXVkaXRvciBjYW4gcmVjb25jaWxlIHRoZSBjb250cmFjdCdzIFVTREMgYmFsYW5jZSBhZ2FpbnN0CnRoZSBzdW0gb2Ygb3V0c3RhbmRpbmcgaG9sZGVyIGNsYWltcyB3aXRob3V0IHNjYW5uaW5nIGV2ZXJ5IGhvbGRlci4AAAAAFnRvdGFsX3dpdGhoZWxkX2JhbGFuY2UAAAAAAAAAAAABAAAACw==",
        "AAAAAAAAAENSZXR1cm4gYSBob2xkZXIncyBzZXR0bGVtZW50LWN1cnJlbmN5IHByZWZlcmVuY2U7IGRlZmF1bHRzIHRvIFVTREMuAAAAABdnZXRfY3VycmVuY3lfcHJlZmVyZW5jZQAAAAABAAAAAAAAAAZob2xkZXIAAAAAABMAAAABAAAH0AAAAAhDdXJyZW5jeQ==",
        "AAAAAAAAAL1TZXQgb3IgdXBkYXRlIHRoZSBjYWxsZXIncyBvd24gc2V0dGxlbWVudC1jdXJyZW5jeSBwcmVmZXJlbmNlLgoKU2VsZi1zZXJ2ZTogZ2F0ZWQgYnkgYHJlcXVpcmVfYXV0aGAgdG8gdGhlIGhvbGRlcidzIG93biBhZGRyZXNzLCBhbmQKcmVzdHJpY3RlZCB0byBhZGRyZXNzZXMgYXBwcm92ZWQgb24gdGhlIHBpbG90IHdoaXRlbGlzdC4AAAAAAAAXc2V0X2N1cnJlbmN5X3ByZWZlcmVuY2UAAAAAAgAAAAAAAAAGaG9sZGVyAAAAAAATAAAAAAAAAAhjdXJyZW5jeQAAB9AAAAAIQ3VycmVuY3kAAAAA",
        "AAAAAAAAAQlSZXR1cm4gYSBjeWNsZSdzIHBlcnNpc3RlZCBkaXN0cmlidXRpb24gc3VtbWFyeSwgaWYgaXQgaGFzIGRpc3RyaWJ1dGVkLgoKUmVhZCBmcm9tIHRoZSBjeWNsZSdzIHN0b3JlZCByZWNvcmQgcmF0aGVyIHRoYW4gZnJvbSB0aGUgYGRpc3RgIGV2ZW50LApzbyBhIGNsaWVudCBjYW4gc3RpbGwgc2hvdyBmZWUsIGN1cnJlbmN5IHRvdGFscywgYW5kIGZhaWxlZC1sZWcgdG90YWxzCmFmdGVyIHRoZSBSUEMncyBldmVudCByZXRlbnRpb24gd2luZG93IGhhcyBwYXNzZWQuAAAAAAAAGGdldF9kaXN0cmlidXRpb25fc3VtbWFyeQAAAAEAAAAAAAAACGN5Y2xlX2lkAAAAEAAAAAEAAAPoAAAH0AAAABNEaXN0cmlidXRpb25TdW1tYXJ5AA==",
        "AAAAAAAAAH9CZWdpbiByZXBsYWNpbmcgdGhlIHBsYXRmb3JtIGZlZSByZWNpcGllbnQuIFRoaXMgdXNlcyB0aGUgc2FtZQp0d28tc3RlcCBmbG93IGFzIHNpZ25lciByb3RhdGlvbiBzbyBhIHR5cG8gY2Fubm90IHJlZGlyZWN0IGZlZXMuAAAAABpyb3RhdGVfZmVlX3JlY2lwaWVudF9zdGFydAAAAAAAAgAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAA1uZXdfcmVjaXBpZW50AAAAAAAAEwAAAAA=",
        "AAAAAAAAADRBY2NlcHQgYSBwZW5kaW5nIHBsYXRmb3JtIGZlZSByZWNpcGllbnQgcmVwbGFjZW1lbnQuAAAAG3JvdGF0ZV9mZWVfcmVjaXBpZW50X2FjY2VwdAAAAAABAAAAAAAAAA1uZXdfcmVjaXBpZW50AAAAAAAAEwAAAAA=",
        "AAAAAAAAADRDYW5jZWwgYSBwZW5kaW5nIHBsYXRmb3JtIGZlZSByZWNpcGllbnQgcmVwbGFjZW1lbnQuAAAAG3JvdGF0ZV9mZWVfcmVjaXBpZW50X2NhbmNlbAAAAAABAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAA",
        "AAAABAAAAAAAAAAAAAAAC1BheW91dEVycm9yAAAAACMAAAAAAAAADk5vdEluaXRpYWxpemVkAAAAAAACAAAAAAAAAAxVbmF1dGhvcml6ZWQAAAADAAAAAAAAAA5Db250cmFjdFBhdXNlZAAAAAAABAAAAAAAAAATSW52YWxpZEV2aWRlbmNlSGFzaAAAAAAFAAAAAAAAABNNaXNzaW5nRXZpZGVuY2VMaW5rAAAAAAYAAAAAAAAAClplcm9BbW91bnQAAAAAAAcAAAAAAAAAFEN5Y2xlQWxyZWFkeVJlY29yZGVkAAAACAAAAAAAAAAQQ3ljbGVOb3RSZWNvcmRlZAAAAAkAAAAAAAAAF0N5Y2xlQWxyZWFkeURpc3RyaWJ1dGVkAAAAAAoAAAAAAAAADkVtcHR5SG9sZGVyU2V0AAAAAAALAAAAAAAAABRSZWNpcGllbnROb3RBcHByb3ZlZAAAAAwAAAAAAAAAEkFyaXRobWV0aWNPdmVyZmxvdwAAAAAADQAAAAAAAAAZSW5zdWZmaWNpZW50UGF5b3V0QmFsYW5jZQAAAAAAAA4AAAAAAAAAClJlZW50cmFuY3kAAAAAAA8AAAAAAAAAEUludGVybmFsSW52YXJpYW50AAAAAAAAEAAAAAAAAAAPU2lnbmVyQ29sbGlzaW9uAAAAABEAAACWQSBwZXItaG9sZGVyIHN3YXAgbGVnIGZhaWxlZCBhdCB0aGUgZXh0ZXJuYWwgdmVudWUgKGlsbGlxdWlkaXR5LCB2ZW51ZSBlcnJvcikuClRoZSBsZWcgaXMgcmVqZWN0ZWQgZm9yIHRoYXQgaG9sZGVyIG9ubHk7IG90aGVyIGhvbGRlcnMgYXJlIHVuYWZmZWN0ZWQuAAAAAAAKU3dhcEZhaWxlZAAAAAAAEgAAAD9UaGUgc3dhcCBkZWxpdmVyZWQgbGVzcyB0aGFuIHRoZSBzaWduZWQgbWluaW11bS1yZWNlaXZlZCBib3VuZC4AAAAAEFNsaXBwYWdlRXhjZWVkZWQAAAATAAAAOkVVUkMvc3dhcC1yb3V0ZXIgY29uZmlndXJhdGlvbiBpcyBtaXNzaW5nIG9yIGluY29uc2lzdGVudC4AAAAAABNSb3V0ZXJOb3RDb25maWd1cmVkAAAAABQAAABhQSBjeWNsZSB3aXRoIEVVUkMtcHJlZmVyZW5jZSBob2xkZXJzIHdhcyBleGVjdXRlZCB3aXRob3V0IGEgcG9zaXRpdmUKbWluaW11bSBleGNoYW5nZSByYXRlIGJvdW5kLgAAAAAAAA5JbnZhbGlkTWluUmF0ZQAAAAAAFQAAAMlUaGUgYWxseS9wcm9wZXJ0eSByZWxhdGlvbnNoaXAgaGFzIGJlZW4gcGVybWFuZW50bHkgdGVybWluYXRlZCB2aWEKYGV4aXRgOyBldmlkZW5jZSByZWNvcmRpbmcgYW5kIGRpc3RyaWJ1dGlvbiBleGVjdXRpb24gYXJlIHJlamVjdGVkCmZvcmV2ZXIgYWZ0ZXIuIERpc3RpbmN0IGZyb20gYENvbnRyYWN0UGF1c2VkYCwgd2hpY2ggaXMgcmV2ZXJzaWJsZS4AAAAAAAAOQ29udHJhY3RFeGl0ZWQAAAAAABYAAAA1YGV4aXRgIHdhcyBpbnZva2VkIHdpdGhvdXQgYSBub24tZW1wdHkgcmVhc29uIHN0cmluZy4AAAAAAAARTWlzc2luZ0V4aXRSZWFzb24AAAAAAAAXAAAARkRpc3RyaWJ1dGlvbiB3YXMgcmVxdWVzdGVkIGZvciBhIGN5Y2xlIHdob3NlIGV2aWRlbmNlIGlzIG5vdCBhcHByb3ZlZC4AAAAAABNFdmlkZW5jZU5vdEFwcHJvdmVkAAAAABgAAAA7QSByZXZpZXcgd2FzIHJlcXVlc3RlZCBvbiBhIGN5Y2xlIHRoYXQgaXMgbm90IGF3YWl0aW5nIG9uZS4AAAAAF0ludmFsaWRTdGF0dXNUcmFuc2l0aW9uAAAAABkAAAA9QSByZWplY3Rpb24gb3IgZGlzcHV0ZSB3YXMgc3VibWl0dGVkIHdpdGhvdXQgYSByZWFzb24gc3RyaW5nLgAAAAAAABNNaXNzaW5nUmV2aWV3UmVhc29uAAAAABoAAAAoTm8gZXZpZGVuY2UgcmVjb3JkIGV4aXN0cyBmb3IgdGhlIGN5Y2xlLgAAABBFdmlkZW5jZU5vdEZvdW5kAAAAGwAAADZOdW1iZXIgb2YgaG9sZGVycyBleGNlZWRzIHRoZSBtYXhpbXVtIHN1cHBvcnRlZCBib3VuZC4AAAAAAA5Ub29NYW55SG9sZGVycwAAAAAAHAAAAJxgdHJhbnNmZXJfYWRtaW5fYWNjZXB0YCB3YXMgY2FsbGVkIGJ5IGFuIGFkZHJlc3MgdGhhdCBkb2VzIG5vdCBtYXRjaAp0aGUgcGVuZGluZyBhZG1pbiByZWNvcmRlZCBieSBgdHJhbnNmZXJfYWRtaW5fc3RhcnRgLCBvciBubyB0cmFuc2ZlcgppcyBwZW5kaW5nIGF0IGFsbC4AAAAPTm90UGVuZGluZ0FkbWluAAAAAB0AAADlYGNsYWltX3dpdGhoZWxkYCB3YXMgaW52b2tlZCB3aXRoIG5vIFVTREMgY3VycmVudGx5IHJlc2VydmVkIGZvciB0aGUKY2FsbGVyLiBFaXRoZXIgdGhlIGhvbGRlciBuZXZlciBoYWQgYSBmYWlsZWQgc3dhcCBsZWcsIG9yIHRoZSB3aXRoaGVsZApiYWxhbmNlIHdhcyBhbHJlYWR5IGNsYWltZWQ6IHRoaXMgY29udHJhY3QgbmV2ZXIgcmVsZWFzZXMgdGhlIHNhbWUKcmVzZXJ2YWJsZSB1bml0IHR3aWNlLgAAAAAAAA5Ob3RoaW5nVG9DbGFpbQAAAAAAHgAAAINUaGUgaW5jb21lLXRva2VuIGJhbGFuY2VzIHN1bSB0byBtb3JlIHRoYW4gaXRzIHRvdGFsIHN1cHBseSwgc28gdGhlCnByby1yYXRhIHNwbGl0IHdvdWxkIHBheSBvdXQgbW9yZSB0aGFuIHRoZSBjeWNsZSdzIGhvbGRlciBwb29sLgAAAAAaSG9sZGVyQmFsYW5jZXNFeGNlZWRTdXBwbHkAAAAAAB8AAABDQSByb2xlIGFjY2VwdCBjYWxsIGRpZCBub3QgbWF0Y2ggdGhlIHBlbmRpbmcgYWRkcmVzcyBmb3IgdGhhdCByb2xlLgAAAAAOTm90UGVuZGluZ1JvbGUAAAAAACAAAACmYHJlY29yZF9ldmlkZW5jZWAgb3IgYHN1Ym1pdF9ldmlkZW5jZWAgd2FzIGNhbGxlZCB3aXRoIGEgYGN5Y2xlX2lkYAp0aGF0IGlzIG5vdCBleGFjdGx5IGBZWVlZLU1NYCB3aXRoIGEgbW9udGggZnJvbSBgMDFgIHRvIGAxMmAsIHRoZSBvbmx5CmZvcm1hdCB0aGUgZGFzaGJvYXJkIHJlYWRzLgAAAAAADkludmFsaWRDeWNsZUlkAAAAAAAhAAAAPWBldmlkZW5jZV9saW5rYCBpcyBsb25nZXIgdGhhbiBgTUFYX0VWSURFTkNFX0xJTktfTEVOYCBieXRlcy4AAAAAAAATRXZpZGVuY2VMaW5rVG9vTG9uZwAAAAAiAAAAZ0EgYHJlYXNvbmAgcGFzc2VkIHRvIGByZXZpZXdfZXZpZGVuY2VgLCBgZmxhZ19kaXNwdXRlYCBvciBgZXhpdGAgaXMKbG9uZ2VyIHRoYW4gYE1BWF9SRUFTT05fTEVOYCBieXRlcy4AAAAADVJlYXNvblRvb0xvbmcAAAAAAAAjAAAAd2ByZWxlYXNlX2R1c3RgIHdhcyBpbnZva2VkIHdpdGggYW4gYW1vdW50IGdyZWF0ZXIgdGhhbiB0aGUgYWNjdW11bGF0ZWQKdW5yZWxlYXNlZCBkdXN0LCBvciB0aGVyZSBpcyBubyBkdXN0IHRvIHJlbGVhc2UuAAAAABBJbnN1ZmZpY2llbnREdXN0AAAAJA==",
        "AAAAAQAAAAAAAAAAAAAAD1N3YXBGYWlsZWRFdmVudAAAAAAEAAAAAAAAABRhbW91bnRfdXNkY19yZXRhaW5lZAAAAAsAAAAAAAAACGN5Y2xlX2lkAAAAEAAAAAAAAAAGaG9sZGVyAAAAAAATAAAAP2BQYXlvdXRFcnJvcmAgZGlzY3JpbWluYW50IGRlc2NyaWJpbmcgd2h5IHRoZSBsZWcgd2FzIHJlamVjdGVkLgAAAAALcmVhc29uX2NvZGUAAAAABA==",
        "AAAAAQAAAAAAAAAAAAAAEUR1c3RSZWxlYXNlZEV2ZW50AAAAAAAAAgAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAlyZWNpcGllbnQAAAAAAAAT",
        "AAAAAQAAAJ5FbWl0dGVkIG9uY2Ugd2hlbiB0aGUgYWxseS9wcm9wZXJ0eSByZWxhdGlvbnNoaXAgaXMgcGVybWFuZW50bHkgdGVybWluYXRlZC4KQ2xpZW50cyBjYW4gd2F0Y2ggdGhpcyB0byByZW5kZXIgdGhlIHRlcm1pbmFsIHN0YXRlIHdpdGhvdXQgcG9sbGluZwpgZXhpdF9zdGF0dXNgLgAAAAAAAAAAABFFeGl0UmVjb3JkZWRFdmVudAAAAAAAAAQAAAAAAAAABGFsbHkAAAATAAAAAAAAAAJhdAAAAAAABgAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAAAAAAZyZWFzb24AAAAAABA=",
        "AAAAAQAAAAAAAAAAAAAAEVN3YXBFeGVjdXRlZEV2ZW50AAAAAAAABAAAAAAAAAAPYW1vdW50X2V1cmNfb3V0AAAAAAsAAAAAAAAADmFtb3VudF91c2RjX2luAAAAAAALAAAAAAAAAAhjeWNsZV9pZAAAABAAAAAAAAAABmhvbGRlcgAAAAAAEw==",
        "AAAAAQAAAAAAAAAAAAAAFFdpdGhoZWxkQ2xhaW1lZEV2ZW50AAAAAgAAAAAAAAALYW1vdW50X3VzZGMAAAAACwAAAAAAAAAGaG9sZGVyAAAAAAAT",
        "AAAAAQAAAAAAAAAAAAAAFUV2aWRlbmNlRGlzcHV0ZWRFdmVudAAAAAAAAAQAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAAAAAAIY3ljbGVfaWQAAAAQAAAAAAAAAAtkaXNwdXRlZF9hdAAAAAAGAAAAAAAAAAZyZWFzb24AAAAAABA=",
        "AAAAAQAAAAAAAAAAAAAAFUV2aWRlbmNlUmVjb3JkZWRFdmVudAAAAAAAAAQAAAAAAAAABGFsbHkAAAATAAAAAAAAAAhjeWNsZV9pZAAAABAAAAAAAAAACG9wZXJhdG9yAAAAEwAAAAAAAAAMdG90YWxfaW5jb21lAAAACw==",
        "AAAAAQAAAAAAAAAAAAAAFUV2aWRlbmNlUmV2aWV3ZWRFdmVudAAAAAAAAAUAAAAAAAAACGFwcHJvdmVkAAAAAQAAAAAAAAAIY3ljbGVfaWQAAAAQAAAAAAAAAAhvcGVyYXRvcgAAABMAAAAAAAAABnJlYXNvbgAAAAAAEAAAAAAAAAALcmV2aWV3ZWRfYXQAAAAABg==",
        "AAAAAQAAAAAAAAAAAAAAFkV2aWRlbmNlU3VibWl0dGVkRXZlbnQAAAAAAAQAAAAAAAAABGFsbHkAAAATAAAAAAAAAAhjeWNsZV9pZAAAABAAAAAAAAAADHN1Ym1pdHRlZF9hdAAAAAYAAAAAAAAADHRvdGFsX2luY29tZQAAAAs=",
        "AAAAAQAAAAAAAAAAAAAAFlBheW91dEluaXRpYWxpemVkRXZlbnQAAAAAAAMAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAEYWxseQAAABMAAAAAAAAACG9wZXJhdG9yAAAAEw==",
        "AAAAAQAAAAAAAAAAAAAAGEV2aWRlbmNlUmVzdWJtaXR0ZWRFdmVudAAAAAUAAAAAAAAABGFsbHkAAAATAAAAAAAAAAhjeWNsZV9pZAAAABAAAAA/VGhlIHN0YXR1cyB0aGUgcmVzdWJtaXNzaW9uIHJlcGxhY2VkOiBgUmVqZWN0ZWRgIG9yIGBEaXNwdXRlZGAuAAAAAA9wcmV2aW91c19zdGF0dXMAAAAH0AAAAA5FdmlkZW5jZVN0YXR1cwAAAAAAAAAAAAxzdWJtaXR0ZWRfYXQAAAAGAAAAAAAAAAx0b3RhbF9pbmNvbWUAAAAL",
        "AAAAAQAAAAAAAAAAAAAAGFJvbGVSb3RhdGlvblN0YXJ0ZWRFdmVudAAAAAMAAAAAAAAAB2N1cnJlbnQAAAAAEwAAAAAAAAAHcGVuZGluZwAAAAATAAAAAAAAAARyb2xlAAAH0AAAAAxSb3RhdGlvblJvbGU=",
        "AAAAAQAAAAAAAAAAAAAAGUFkbWluVHJhbnNmZXJTdGFydGVkRXZlbnQAAAAAAAACAAAAAAAAAA1jdXJyZW50X2FkbWluAAAAAAAAEwAAAAAAAAAJbmV3X2FkbWluAAAAAAAAEw==",
        "AAAAAQAAAAAAAAAAAAAAGVJvbGVSb3RhdGlvbkFjY2VwdGVkRXZlbnQAAAAAAAADAAAAAAAAAAhwcmV2aW91cwAAABMAAAAAAAAAC3JlcGxhY2VtZW50AAAAABMAAAAAAAAABHJvbGUAAAfQAAAADFJvdGF0aW9uUm9sZQ==",
        "AAAAAQAAAAAAAAAAAAAAGkFkbWluVHJhbnNmZXJBY2NlcHRlZEV2ZW50AAAAAAACAAAAAAAAAAluZXdfYWRtaW4AAAAAAAATAAAAAAAAAAlvbGRfYWRtaW4AAAAAAAAT",
        "AAAAAQAAAAAAAAAAAAAAGkN1cnJlbmN5UHJlZmVyZW5jZVNldEV2ZW50AAAAAAACAAAAAAAAAAhjdXJyZW5jeQAAB9AAAAAIQ3VycmVuY3kAAAAAAAAABmhvbGRlcgAAAAAAEw==",
        "AAAAAQAAAAAAAAAAAAAAGlJvbGVSb3RhdGlvbkNhbmNlbGxlZEV2ZW50AAAAAAACAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAABHJvbGUAAAfQAAAADFJvdGF0aW9uUm9sZQ==",
        "AAAAAQAAAAAAAAAAAAAAG0FkbWluVHJhbnNmZXJDYW5jZWxsZWRFdmVudAAAAAABAAAAAAAAAAVhZG1pbgAAAAAAABM=",
        "AAAAAgAAAAAAAAAAAAAAB0RhdGFLZXkAAAAAFgAAAAAAAAAAAAAABUFkbWluAAAAAAAAAAAAAAAAAAAIT3BlcmF0b3IAAAAAAAAAAAAAAARBbGx5AAAAAAAAAAAAAAAUUGxhdGZvcm1GZWVSZWNpcGllbnQAAAAAAAAAAAAAAAtJbmNvbWVUb2tlbgAAAAAAAAAAAAAAAAlXaGl0ZWxpc3QAAAAAAAAAAAAAAAAAAAlVc2RjVG9rZW4AAAAAAAAAAAAAAAAAAAlFdXJjVG9rZW4AAAAAAAAAAAAAAAAAAApTd2FwUm91dGVyAAAAAAAAAAAAAAAAAAZQYXVzZWQAAAAAAAAAAAAAAAAABUd1YXJkAAAAAAAAAQAAAAAAAAAIRXZpZGVuY2UAAAABAAAAEAAAAAEAAAAAAAAAEkN1cnJlbmN5UHJlZmVyZW5jZQAAAAAAAQAAABMAAAABAAAAAAAAAAxTd2FwRmFpbHVyZXMAAAABAAAAEAAAAAAAAAAAAAAABEV4aXQAAAABAAABOFVTREMgcmVzZXJ2ZWQgaW4gdGhpcyBjb250cmFjdCBmb3IgYSBob2xkZXIgd2hvc2UgRVVSQyBzd2FwIGxlZyBmYWlsZWQKYW5kIHdobyBoYXMgbm90IHlldCBjbGFpbWVkIGl0LgoKS2VwdCBzZXBhcmF0ZSBmcm9tIHRoZSBjeWNsZSByZWNvcmQgYmVjYXVzZSBhIGhvbGRlcidzIHJlc2VydmUgaXMKY3VtdWxhdGl2ZSBhY3Jvc3MgY3ljbGVzIGFuZCBtdXN0IGJlIHJlbGVhc2FibGUgaW4gb25lIGNhbGwuIEl0IGlzIG9ubHkKd3JpdHRlbiBvbiBhIGZhaWxlZCBsZWcsIHNvIGEgbm9ybWFsIGRpc3RyaWJ1dGlvbiBhZGRzIG5vIGxlZGdlciBrZXlzLgAAAA9XaXRoaGVsZEJhbGFuY2UAAAAAAQAAABMAAAAAAAAAvlN1bSBvZiBldmVyeSBvdXRzdGFuZGluZyBgV2l0aGhlbGRCYWxhbmNlYC4gSW5zdGFuY2Ugc3RvcmFnZSwgc28gaXQKY29zdHMgbm8gYWRkaXRpb25hbCBmb290cHJpbnQgZW50cnkgYW5kIGxldHMgYGV4ZWN1dGVfZGlzdHJpYnV0aW9uYApwcm92ZSBpdCBuZXZlciBzcGVuZHMgYW5vdGhlciBob2xkZXIncyByZXNlcnZlZCBmdW5kcy4AAAAAAA1Ub3RhbFdpdGhoZWxkAAAAAAAAAAAAALZTdW0gb2YgdW5yZWxlYXNlZCByb3VuZGluZyBkdXN0IGFjY3VtdWxhdGVkIGZyb20gaW50ZWdlciBkaXZpc2lvbiBhY3Jvc3MKZGlzdHJpYnV0aW9uIGN5Y2xlcy4gSW5zdGFuY2Ugc3RvcmFnZSwgc28gcmVhZGluZyBvciB1cGRhdGluZyBpdCBhZGRzCm5vIGFkZGl0aW9uYWwgbGVkZ2VyIGZvb3RwcmludCBlbnRyaWVzLgAAAAAACVRvdGFsRHVzdAAAAAAAAAAAAAAAAAAADFBlbmRpbmdBZG1pbgAAAAAAAAAAAAAAD1BlbmRpbmdPcGVyYXRvcgAAAAAAAAAAAAAAAAtQZW5kaW5nQWxseQAAAAAAAAAAAAAAABtQZW5kaW5nUGxhdGZvcm1GZWVSZWNpcGllbnQA",
      ]),
      options,
    );
  }
  public readonly fromJSON = {
    config: this.txFromJSON<PayoutSplitConfig>,
    exit: this.txFromJSON<null>,
    pause: this.txFromJSON<null>,
    unpause: this.txFromJSON<null>,
    is_paused: this.txFromJSON<boolean>,
    initialize: this.txFromJSON<null>,
    exit_status: this.txFromJSON<Option<ExitRecord>>,
    flag_dispute: this.txFromJSON<null>,
    get_evidence: this.txFromJSON<Option<EvidenceRecord>>,
    pending_ally: this.txFromJSON<Option<string>>,
    start_review: this.txFromJSON<null>,
    pending_admin: this.txFromJSON<Option<string>>,
    claim_withheld: this.txFromJSON<null>,
    record_evidence: this.txFromJSON<null>,
    review_evidence: this.txFromJSON<null>,
    submit_evidence: this.txFromJSON<null>,
    pending_operator: this.txFromJSON<Option<string>>,
    get_swap_failures: this.txFromJSON<Array<SwapFailureRecord>>,
    rotate_ally_start: this.txFromJSON<null>,
    rotate_ally_accept: this.txFromJSON<null>,
    rotate_ally_cancel: this.txFromJSON<null>,
    execute_distribution: this.txFromJSON<DistributionSummary>,
    get_withheld_balance: this.txFromJSON<i128>,
    transfer_admin_start: this.txFromJSON<null>,
    eurc_swap_path_status: this.txFromJSON<Option<EurcSwapPathStatus>>,
    get_holder_settlement: this.txFromJSON<Option<HolderSettlement>>,
    pending_fee_recipient: this.txFromJSON<Option<string>>,
    rotate_operator_start: this.txFromJSON<null>,
    transfer_admin_accept: this.txFromJSON<null>,
    transfer_admin_cancel: this.txFromJSON<null>,
    rotate_operator_accept: this.txFromJSON<null>,
    rotate_operator_cancel: this.txFromJSON<null>,
    total_withheld_balance: this.txFromJSON<i128>,
    total_dust: this.txFromJSON<i128>,
    release_dust: this.txFromJSON<i128>,
    get_currency_preference: this.txFromJSON<Currency>,
    set_currency_preference: this.txFromJSON<null>,
    get_distribution_summary: this.txFromJSON<Option<DistributionSummary>>,
    rotate_fee_recipient_start: this.txFromJSON<null>,
    rotate_fee_recipient_accept: this.txFromJSON<null>,
    rotate_fee_recipient_cancel: this.txFromJSON<null>,
  };
}
