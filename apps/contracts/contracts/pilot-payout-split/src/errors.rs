use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PayoutError {
    NotInitialized = 2,
    Unauthorized = 3,
    ContractPaused = 4,
    InvalidEvidenceHash = 5,
    MissingEvidenceLink = 6,
    ZeroAmount = 7,
    CycleAlreadyRecorded = 8,
    CycleNotRecorded = 9,
    CycleAlreadyDistributed = 10,
    EmptyHolderSet = 11,
    RecipientNotApproved = 12,
    ArithmeticOverflow = 13,
    InsufficientPayoutBalance = 14,
    Reentrancy = 15,
    InternalInvariant = 16,
    SignerCollision = 17,
    /// A per-holder swap leg failed at the external venue (illiquidity, venue error).
    /// The leg is rejected for that holder only; other holders are unaffected.
    SwapFailed = 18,
    /// The swap delivered less than the signed minimum-received bound.
    SlippageExceeded = 19,
    /// EURC/swap-router configuration is missing or inconsistent.
    RouterNotConfigured = 20,
    /// A cycle with EURC-preference holders was executed without a positive
    /// minimum exchange rate bound.
    InvalidMinRate = 21,
    /// The ally/property relationship has been permanently terminated via
    /// `exit`; evidence recording and distribution execution are rejected
    /// forever after. Distinct from `ContractPaused`, which is reversible.
    ContractExited = 22,
    /// `exit` was invoked without a non-empty reason string.
    MissingExitReason = 23,
    /// Distribution was requested for a cycle whose evidence is not approved.
    EvidenceNotApproved = 24,
    /// A review was requested on a cycle that is not awaiting one.
    InvalidStatusTransition = 25,
    /// A rejection or dispute was submitted without a reason string.
    MissingReviewReason = 26,
    /// No evidence record exists for the cycle.
    EvidenceNotFound = 27,
    /// Number of holders exceeds the maximum supported bound.
    TooManyHolders = 28,
    /// `transfer_admin_accept` was called by an address that does not match
    /// the pending admin recorded by `transfer_admin_start`, or no transfer is pending at all.
    NotPendingAdmin = 29,
    /// `claim_withheld` was invoked with no USDC currently reserved for the
    /// caller. Either the holder never had a failed swap leg, or the withheld
    /// balance was already claimed: this contract never releases the same
    /// reservable unit twice.
    NothingToClaim = 30,
    /// The income-token balances sum to more than its total supply, so the
    /// pro-rata split would pay out more than the cycle's holder pool.
    HolderBalancesExceedSupply = 31,
    /// A role accept call did not match the pending address for that role.
    NotPendingRole = 32,
    /// `record_evidence` or `submit_evidence` was called with a `cycle_id`
    /// that is not exactly `YYYY-MM` with a month from `01` to `12`, the only
    /// format the dashboard reads.
    InvalidCycleId = 33,
    /// `evidence_link` is longer than `MAX_EVIDENCE_LINK_LEN` bytes.
    EvidenceLinkTooLong = 34,
    /// A `reason` passed to `review_evidence`, `flag_dispute` or `exit` is
    /// longer than `MAX_REASON_LEN` bytes.
    ReasonTooLong = 35,
    /// `release_dust` was invoked with an amount greater than the accumulated
    /// unreleased dust, or there is no dust to release.
    InsufficientDust = 36,
    /// `claim_compliance_hold` was invoked with no USDC presently held for
    /// the caller under a compliance hold. Either the holder was never held,
    /// or the held balance was already claimed.
    NothingHeld = 37,
}
