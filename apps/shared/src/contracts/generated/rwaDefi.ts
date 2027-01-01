import { Buffer } from "buffer";
import {
  AssembledTransaction,
  Client as ContractClient,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";

const browserWindow = globalThis as typeof globalThis & {
  window?: { Buffer?: typeof Buffer };
};

if (browserWindow.window) {
  browserWindow.window.Buffer = browserWindow.window.Buffer || Buffer;
}

/**
 * Asset type
 */
export type Asset =
  | { tag: "Stellar"; values: readonly [string] }
  | { tag: "Other"; values: readonly [string] };

/**
 * Price data for an asset at a specific timestamp
 */
export interface PriceData {
  price: i128;
  timestamp: u64;
}

export const ContractError = {
  1: { message: "NotAdmin" },
  2: { message: "NotPendingAdmin" },
  3: { message: "AlreadyInitialized" },
  4: { message: "Unauthorized" },
  5: { message: "ContractPaused" },
  6: { message: "ContractNotPaused" },
  7: { message: "BalanceOverflow" },
  8: { message: "InsufficientBalance" },
  9: { message: "InsufficientAllowance" },
  10: { message: "BorrowRateUtilizationMulOverflow" },
  11: { message: "BorrowRateBaseAddOverflow" },
  12: { message: "BorrowRateBaseSlope1AddOverflow" },
  13: { message: "BorrowRateExcessMulOverflow" },
  14: { message: "BorrowRateRateAtOptimalAddOverflow" },
  15: { message: "SupplyRateBorrowRateMulOverflow" },
  16: { message: "NewIndexMulOverflow" },
  17: { message: "PowPrecisionOverflow" },
  18: { message: "RecoveryAlreadyScheduled" },
  19: { message: "NoRecoveryScheduled" },
  20: { message: "TimelockNotExpired" },
  21: { message: "TimelockOverflow" },
  /**
   * Oracle price age exceeds the configured max_age threshold
   */
  22: { message: "StalePrice" },
  /**
   * Oracle returned no price data for the requested asset
   */
  23: { message: "PriceNotAvailable" },
  /**
   * Oracle price is zero or negative
   */
  24: { message: "InvalidPrice" },
  /**
   * Normalized price is below the configured minimum floor
   */
  25: { message: "PriceBelowFloor" },
  /**
   * Oracle contract address has not been configured
   */
  26: { message: "OracleNotConfigured" },
  /**
   * Decimal normalization overflowed or underflowed
   */
  27: { message: "PriceScalingOverflow" },
  /**
   * Oracle price timestamp is too far in the future
   */
  28: { message: "OraclePriceInFuture" },
  /**
   * Buyer offered a payment token the listing does not accept
   */
  29: { message: "PaymentTokenMismatch" },
  /**
   * A borrow position cannot mix collateral assets
   */
  30: { message: "CollateralAssetMismatch" },
  /**
   * The requested reserve withdrawal exceeds withdrawable reserves
   */
  31: { message: "InsufficientReserves" },
  32: { message: "InvestorNotApproved" },
  /**
   * A liquidation would repay no debt or seize no collateral
   */
  33: { message: "LiquidationAmountZero" },
  /**
   * A collateral top-up or withdrawal amount must be positive
   */
  34: { message: "InvalidAmount" },
  /**
   * The caller has no borrow position in this pool
   */
  35: { message: "PositionNotFound" },
  /**
   * A withdrawal asks for more collateral than the position holds
   */
  36: { message: "InsufficientCollateral" },
  /**
   * The position would end above the collateral factor limit
   */
  37: { message: "CollateralFactorExceeded" },
  /**
   * The position would end below the minimum health factor `borrow` enforces
   */
  38: { message: "HealthFactorTooLow" },
  /**
   * The collateral asset is not on this pool's allowlist
   */
  39: { message: "CollateralNotAllowed" },
  /**
   * The pool's collateral allowlist has reached its maximum size
   */
  40: { message: "CollateralAllowlistFull" },
  /**
   * The requested lending pool does not exist
   */
  41: { message: "PoolNotFound" },
  /**
   * Oracle deviation configuration is out of the allowed range
   */
  42: { message: "InvalidOracleDeviationConfig" },
  /**
   * Oracle price history is missing, too short, or does not contain the latest record
   */
  43: { message: "InsufficientPriceHistory" },
  /**
   * Latest oracle price deviates too far from the recent price reference
   */
  44: { message: "PriceDeviation" },
  /**
   * The pool is deactivated and does not accept new deposits or borrows
   */
  45: { message: "PoolInactive" },
  /**
   * Normalized price is above the configured maximum ceiling
   */
  46: { message: "PriceAboveCeiling" },
  /**
   * Oracle guardrail configuration values are invalid
   */
  47: { message: "InvalidOracleConfig" },
  /**
   * Property has no on-chain listing metadata
   */
  49: { message: "PropertyNotListed" },
  /**
   * Property listing is not verified
   */
  50: { message: "PropertyNotVerified" },
  /**
   * Property listing is inactive (delisted)
   */
  51: { message: "PropertyNotActive" },
  /**
   * Requested shares exceed the remaining listed share inventory
   */
  52: { message: "InsufficientSharesAvailable" },
  /**
   * Pool risk parameter is out of bounds
   */
  53: { message: "InvalidRiskParams" },
  /**
   * Interest rate model parameter is out of bounds
   */
  54: { message: "InvalidInterestModel" },
};

export type Role =
  | { tag: "Admin"; values: void }
  | { tag: "Pauser"; values: void }
  | { tag: "Oracle"; values: void }
  | { tag: "Verifier"; values: void }
  | { tag: "Liquidator"; values: void }
  | { tag: "EmergencyGuard"; values: void };

export type RoleKey =
  | { tag: "Admin"; values: void }
  | { tag: "Paused"; values: void }
  | { tag: "HasRole"; values: readonly [string, Role] }
  | { tag: "RoleMembers"; values: readonly [Role] }
  | { tag: "PendingAdmin"; values: void }
  | { tag: "PendingRecovery"; values: void };

export interface PendingRecoveryData {
  earliest_execution: u64;
  scheduled_at: u64;
  scheduled_by: string;
}

/**
 * Storage key types for the lending module
 */
export type LendingKey =
  | { tag: "Pool"; values: readonly [string] }
  | { tag: "PoolList"; values: void }
  | { tag: "PoolCount"; values: void }
  | { tag: "DepositPosition"; values: readonly [string, string] }
  | { tag: "BorrowPosition"; values: readonly [string, string] }
  | { tag: "UserDeposits"; values: readonly [string] }
  | { tag: "UserBorrows"; values: readonly [string] }
  | { tag: "PoolTotalDeposits"; values: readonly [string] }
  | { tag: "PoolTotalBorrows"; values: readonly [string] }
  | { tag: "PoolInterestIndex"; values: readonly [string] }
  | { tag: "PoolLastAccrual"; values: readonly [string] }
  | { tag: "PoolReserves"; values: readonly [string] }
  | { tag: "InterestRateModel"; values: readonly [string] }
  | { tag: "LendingConfig"; values: void }
  | { tag: "PoolPaused"; values: readonly [string] }
  | { tag: "Admin"; values: void }
  | { tag: "OracleAddress"; values: void }
  | { tag: "OracleMaxAge"; values: void }
  | { tag: "OracleMinPrice"; values: void }
  | { tag: "OracleMaxDeviationBps"; values: void }
  | { tag: "OracleDeviationRecords"; values: void }
  | { tag: "LastOraclePrice"; values: readonly [string] }
  | { tag: "PoolSupplyIndex"; values: readonly [string] }
  | { tag: "PoolAssetDecimals"; values: readonly [string] }
  | { tag: "AssetDecimals"; values: readonly [string] }
  | { tag: "PoolMinPositionDebt"; values: readonly [string] }
  | { tag: "PoolCollateralAllowlist"; values: readonly [string] }
  | { tag: "OracleAssetConfig"; values: readonly [string] };

/**
 * Per-asset oracle guardrail configuration.
 *
 * When set under [`LendingKey::OracleAssetConfig`], these values override the
 * global oracle max age and price bounds for that asset.
 */
export interface OracleAssetConfig {
  /**
   * Maximum acceptable price age in seconds. `0` means use the global max age
   */
  max_age: u64;
  /**
   * Maximum acceptable normalized price (ceiling). `0` disables the ceiling
   */
  max_price: i128;
  /**
   * Minimum acceptable normalized price (floor). `0` disables the floor
   */
  min_price: i128;
}

/**
 * Retired oracle price snapshot: normalized price + feed timestamp.
 *
 * The contract no longer writes [`LendingKey::LastOraclePrice`] entries.
 * The type and key variant remain so existing storage encodings do not change.
 */
export interface OraclePriceSnapshot {
  /**
   * Price normalized to 18-decimal precision
   */
  price: i128;
  /**
   * Timestamp reported by the SEP-40 oracle feed
   */
  timestamp: u64;
}

/**
 * Lending pool configuration and state
 */
export interface LendingPool {
  /**
   * Asset symbol (e.g., "USDC")
   */
  asset: string;
  /**
   * Asset contract address
   */
  asset_address: string;
  /**
   * Close factor - max % of debt liquidatable per tx (e.g., 50% = 500000000000000000)
   */
  close_factor: i128;
  /**
   * Collateral factor (e.g., 75% = 750000000000000000)
   */
  collateral_factor: i128;
  /**
   * Pool creation timestamp
   */
  created_at: u64;
  /**
   * Unique pool identifier
   */
  id: string;
  /**
   * Whether pool is active
   */
  is_active: boolean;
  /**
   * Liquidation penalty (e.g., 5% = 50000000000000000)
   */
  liquidation_penalty: i128;
  /**
   * Liquidation threshold (e.g., 80% = 800000000000000000)
   */
  liquidation_threshold: i128;
  /**
   * Pool display name
   */
  name: string;
  /**
   * Reserve factor in basis points (e.g., 1000 = 10%)
   */
  reserve_factor: u32;
}

/**
 * Lending pool event data
 */
export interface DepositEvent {
  amount: i128;
  depositor: string;
  pool_id: string;
}

/**
 * Withdraw event data
 */
export interface WithdrawEvent {
  amount: i128;
  depositor: string;
  pool_id: string;
}

/**
 * Pool created event data
 */
export interface PoolCreatedEvent {
  admin: string;
  pool_id: string;
}

/**
 * Emitted when a liquidation writes off debt that no collateral backs
 */
export interface BadDebtWrittenOffEvent {
  /**
   * Total debt removed from the books
   */
  amount: i128;
  borrower: string;
  /**
   * Portion absorbed by the pool reserves
   */
  covered_by_reserves: i128;
  pool_id: string;
  /**
   * Portion shared by depositors through the supply index
   */
  socialized: i128;
}

/**
 * Reserve withdrawal event data
 */
export interface ReservesWithdrawnEvent {
  amount: i128;
  caller: string;
  pool_id: string;
  recipient: string;
}

/**
 * Emitted when a collateral asset is added to or removed from a pool's allowlist
 */
export interface PoolCollateralAllowlistEvent {
  /**
   * True when the asset was added, false when removed
   */
  allowed: boolean;
  asset: string;
  pool_id: string;
}

/**
 * Interest rate model parameters
 * Uses linear model: rate = base + (utilization * slope)
 */
export interface InterestRateModel {
  /**
   * Base rate (in PRECISION units, e.g., 2% = 0.02 * PRECISION)
   */
  base_rate: i128;
  /**
   * Optimal utilization rate (e.g., 80% = 0.8 * PRECISION)
   */
  optimal_utilization: i128;
  /**
   * Slope below optimal utilization
   */
  slope1: i128;
  /**
   * Slope above optimal utilization
   */
  slope2: i128;
}

/**
 * Borrow position for a user in a pool
 */
export interface BorrowPosition {
  /**
   * Timestamp of borrow
   */
  borrowed_at: u64;
  /**
   * Borrower address
   */
  borrower: string;
  /**
   * Collateral amount
   */
  collateral_amount: i128;
  /**
   * Collateral asset address
   */
  collateral_asset: string;
  /**
   * Interest index at borrow time
   */
  index_at_borrow: i128;
  /**
   * Pool ID
   */
  pool_id: string;
  /**
   * Principal borrowed
   */
  principal: i128;
}

/**
 * Deposit position for a user in a pool
 */
export interface DepositPosition {
  /**
   * Deposit amount in underlying tokens
   */
  amount: i128;
  /**
   * Timestamp of deposit
   */
  deposited_at: u64;
  /**
   * Depositor address
   */
  depositor: string;
  /**
   * Supply index at the position's last balance update
   */
  index_at_deposit: i128;
  /**
   * Pool ID
   */
  pool_id: string;
  /**
   * Compatibility mirror of the deposit's indexed principal amount
   */
  shares: i128;
}

/**
 * Storage keys for the property tokenization contract
 *
 * This enum defines unique storage keys to prevent collisions and organize
 * contract data efficiently. Each key type corresponds to a specific data
 * structure stored on-chain.
 */
export type StorageKey =
  | { tag: "TokenConfig"; values: void }
  | { tag: "Property"; values: readonly [u64] }
  | { tag: "ShareBalance"; values: readonly [u64, string] }
  | { tag: "TotalShares"; values: readonly [u64] }
  | { tag: "Admin"; values: void }
  | { tag: "PropertyCounter"; values: void }
  | { tag: "Allowance"; values: readonly [u64, string, string] }
  | { tag: "AvailableShares"; values: readonly [u64] }
  | { tag: "PricePerShare"; values: readonly [u64] }
  | { tag: "PropertyVerified"; values: readonly [u64] }
  | { tag: "PaymentToken"; values: readonly [u64] };

/**
 * Token configuration for the property tokenization contract
 *
 * This structure stores global configuration for the token, including
 * metadata like symbol, name, and admin settings. Storage is optimized
 * by using a single instance per contract.
 */
export interface TokenConfig {
  /**
   * Admin address with special permissions
   */
  admin: string;
  /**
   * Number of decimal places (typically 7 for Soroban)
   */
  decimals: u32;
  /**
   * Whether the contract is initialized
   */
  initialized: boolean;
  /**
   * Token name (e.g., "Property Token")
   */
  name: string;
  /**
   * Token symbol (e.g., "PRPT")
   */
  symbol: string;
}

/**
 * Property metadata stored on-chain
 *
 * This structure contains all essential information about a tokenized property.
 * Fields are optimized for storage cost while maintaining necessary data integrity.
 */
export interface PropertyMetadata {
  /**
   * Timestamp when the property was registered
   */
  created_at: u64;
  /**
   * Detailed description of the property
   */
  description: string;
  /**
   * Whether the property is active for trading
   */
  is_active: boolean;
  /**
   * Physical location or address
   */
  location: string;
  /**
   * Property name or title
   */
  name: string;
  /**
   * Address of the property owner/creator
   */
  owner: string;
  /**
   * Unique identifier for the property
   */
  property_id: u64;
  /**
   * Total number of shares available for this property
   */
  total_shares: u64;
  /**
   * Total valuation in base currency units
   */
  valuation: i128;
}

export interface Client {
  /**
   * Construct and simulate a repay transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Repay part or all of a borrow position's debt.
   *
   * A partial repayment lowers the debt and keeps the whole collateral in the
   * position, so the health factor improves; `collateral_released` is `0` in
   * the return value and in the repay event. Repaying the full debt (or more,
   * which is clamped to the debt) closes the position and returns all of its
   * collateral. Use `add_collateral` and `withdraw_collateral` to move
   * collateral without changing the debt.
   */
  repay: (
    {
      borrower,
      pool_id,
      amount,
    }: { borrower: string; pool_id: string; amount: i128 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<BorrowPosition>>>;

  /**
   * Construct and simulate a borrow transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  borrow: (
    {
      borrower,
      pool_id,
      amount,
      collateral_asset,
      collateral_amount,
    }: {
      borrower: string;
      pool_id: string;
      amount: i128;
      collateral_asset: string;
      collateral_amount: i128;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<BorrowPosition>>>;

  /**
   * Construct and simulate a approve transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  approve: (
    {
      owner,
      spender,
      property_id,
      amount,
    }: { owner: string; spender: string; property_id: u64; amount: u64 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a deposit transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  deposit: (
    {
      depositor,
      pool_id,
      amount,
    }: { depositor: string; pool_id: string; amount: i128 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a get_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_pool: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<LendingPool>>;

  /**
   * Construct and simulate a withdraw transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  withdraw: (
    {
      depositor,
      pool_id,
      amount,
    }: { depositor: string; pool_id: string; amount: i128 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a liquidate transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Liquidate an underwater borrow position.
   *
   * A position is eligible for liquidation when its health factor drops below 1.0
   * (i.e. `health_factor < PRECISION`). The liquidator repays `debt_to_cover`
   * of the borrower's debt and receives the equivalent collateral value plus a
   * liquidation penalty (bonus).
   *
   * * The close factor caps the debt repaid per call, unless the debt left
   * after that cap would fall below the pool's minimum position debt, in
   * which case the whole position can be closed.
   * * When the collateral cannot cover the repaid debt plus penalty, all of it
   * is seized and `debt_to_cover` is lowered to what that collateral pays
   * for, so the liquidator never pays more than the value received.
   * * When no collateral is left and debt remains, that debt is written off:
   * reserves absorb it first and depositors share the rest through the
   * supply index. The position is closed in the same call.
   *
   * # Arguments
   * * `liquidator`       - Address of the account performing the liquidation.
   * * `pool_id`          - The lending pool identifie
   */
  liquidate: (
    {
      liquidator,
      pool_id,
      borrower_address,
      debt_to_cover,
    }: {
      liquidator: string;
      pool_id: string;
      borrower_address: string;
      debt_to_cover: i128;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<BorrowPosition>>>;

  /**
   * Construct and simulate a pause_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pause a single lending pool, independent of the global emergency pause.
   * Gated the same way as `emergency_pause`: admin, `Pauser`, or `EmergencyGuard`.
   */
  pause_pool: (
    { caller, pool_id }: { caller: string; pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a set_oracle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  set_oracle: (
    { oracle_address, caller }: { oracle_address: string; caller: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a burn_shares transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  burn_shares: (
    {
      owner,
      property_id,
      amount,
    }: { owner: string; property_id: u64; amount: u64 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a create_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  create_pool: (
    {
      admin,
      pool_id,
      name,
      asset,
      asset_address,
      collateral_factor,
      liquidation_threshold,
      liquidation_penalty,
      close_factor,
      reserve_factor,
    }: {
      admin: string;
      pool_id: string;
      name: string;
      asset: string;
      asset_address: string;
      collateral_factor: i128;
      liquidation_threshold: i128;
      liquidation_penalty: i128;
      close_factor: i128;
      reserve_factor: u32;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a get_balance transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_balance: (
    { property_id, owner }: { property_id: u64; owner: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<u64>>;

  /**
   * Construct and simulate a mint_shares transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  mint_shares: (
    {
      admin,
      property_id,
      recipient,
      amount,
    }: { admin: string; property_id: u64; recipient: string; amount: u64 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a get_reserves transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_reserves: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<i128>>;

  /**
   * Construct and simulate a unpause_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Unpause a single lending pool previously paused with `pause_pool`.
   */
  unpause_pool: (
    { caller, pool_id }: { caller: string; pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a get_allowance transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_allowance: (
    {
      property_id,
      owner,
      spender,
    }: { property_id: u64; owner: string; spender: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<u64>>;

  /**
   * Construct and simulate a list_property transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * List a property for sale and open it for `purchase_shares`.
   *
   * Stores the property metadata, marks it verified, and records the sale
   * parameters (price per share, shares for sale and the accepted payment
   * token) in persistent storage. Display metadata such as the name lives in
   * the API database; the chain keeps only the minimal fields this contract
   * needs, keyed by `property_id`.
   */
  list_property: (
    {
      admin,
      property_id,
      owner,
      price_per_share,
      shares_for_sale,
      payment_token,
    }: {
      admin: string;
      property_id: u64;
      owner: string;
      price_per_share: i128;
      shares_for_sale: u64;
      payment_token: string;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a transfer_from transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  transfer_from: (
    {
      spender,
      from,
      to,
      property_id,
      amount,
    }: {
      spender: string;
      from: string;
      to: string;
      property_id: u64;
      amount: u64;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a add_collateral transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Add collateral to an existing borrow position without borrowing more.
   *
   * This only lowers the position's risk, so, like `repay`, it is deliberately
   * not gated by the global or the per-pool pause, and it needs no oracle
   * price. The collateral is the position's own `collateral_asset`.
   *
   * Follows checks-effects-interactions: the position is written before the
   * token transfer.
   *
   * # Errors
   * * `InvalidAmount` when `amount <= 0`.
   * * `PositionNotFound` when `borrower` has no position in the pool.
   * * `BalanceOverflow` when the new collateral amount overflows.
   */
  add_collateral: (
    {
      borrower,
      pool_id,
      amount,
    }: { borrower: string; pool_id: string; amount: i128 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<BorrowPosition>>>;

  /**
   * Construct and simulate a accrue_interest transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  accrue_interest: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a cancel_recovery transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_recovery: (
    { caller }: { caller: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a emergency_pause transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  emergency_pause: (
    { caller }: { caller: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a purchase_shares transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  purchase_shares: (
    {
      buyer,
      property_id,
      amount,
      payment_token,
    }: { buyer: string; property_id: u64; amount: u64; payment_token: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a set_pool_active transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Activate or deactivate a lending pool.
   *
   * Deactivating a pool retires it for new business: `deposit` and `borrow`
   * fail with `PoolInactive`, while every exit stays open so existing
   * positions can wind down. `withdraw`, `repay`, `liquidate`,
   * `withdraw_reserves`, `add_collateral`, `withdraw_collateral`,
   * `accrue_interest` and the views do not depend on `is_active`.
   * Reactivating the pool restores every operation. The global pause and
   * the per-pool pause keep applying on top of this switch.
   *
   * Emits `pool_updated` with parameter `is_active` and the old and new
   * state as `0` or `1`.
   *
   * # Errors
   * * Panics with `only admin` when `caller` is not the contract admin.
   * * `PoolNotFound` when the pool does not exist.
   */
  set_pool_active: (
    {
      caller,
      pool_id,
      active,
    }: { caller: string; pool_id: string; active: boolean },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a transfer_shares transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  transfer_shares: (
    {
      from,
      to,
      property_id,
      amount,
    }: { from: string; to: string; property_id: u64; amount: u64 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a execute_recovery transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  execute_recovery: (
    { caller }: { caller: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a get_total_shares transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_total_shares: (
    { property_id }: { property_id: u64 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<u64>>;

  /**
   * Construct and simulate a get_user_borrows transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_user_borrows: (
    { user }: { user: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Array<string>>>;

  /**
   * Construct and simulate a set_close_factor transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Configure the close factor for a pool - max % of debt liquidatable per tx.
   *
   * * `pool_id`         – The lending pool identifier.
   * * `new_close_factor` – New close factor in PRECISION units (e.g., 50% = 500_000_000_000_000_000).
   * * `caller`           – Must be the contract admin.
   */
  set_close_factor: (
    {
      caller,
      pool_id,
      new_close_factor,
    }: { caller: string; pool_id: string; new_close_factor: i128 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a get_health_factor transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Calculate the current health factor for a borrow position.
   *
   * Returns the health factor in PRECISION units (1.0 = PRECISION).
   * A value below PRECISION means the position is underwater and eligible
   * for liquidation. This is a read-only view that does not modify state.
   */
  get_health_factor: (
    { user, pool_id }: { user: string; pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<i128>>>;

  /**
   * Construct and simulate a get_oracle_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the current oracle guardrail parameters: `(max_age, min_price)`.
   */
  get_oracle_config: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<readonly [u64, i128]>>;

  /**
   * Construct and simulate a get_total_borrows transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_total_borrows: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<i128>>;

  /**
   * Construct and simulate a get_user_deposits transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_user_deposits: (
    { user }: { user: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Array<string>>>;

  /**
   * Construct and simulate a schedule_recovery transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  schedule_recovery: (
    { caller }: { caller: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a set_oracle_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Configure oracle guardrail parameters.
   *
   * * `max_age`   – maximum acceptable price age in seconds (0 = use default 3600).
   * * `min_price` – minimum normalized price (floor). Set to 0 to disable.
   */
  set_oracle_config: (
    {
      caller,
      max_age,
      min_price,
    }: { caller: string; max_age: u64; min_price: i128 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a withdraw_reserves transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  withdraw_reserves: (
    {
      caller,
      pool_id,
      to,
      amount,
    }: { caller: string; pool_id: string; to: string; amount: i128 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a get_interest_index transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_interest_index: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<i128>>;

  /**
   * Construct and simulate a get_total_deposits transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_total_deposits: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<i128>>;

  /**
   * Construct and simulate a get_borrow_position transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_borrow_position: (
    { user, pool_id }: { user: string; pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<BorrowPosition>>;

  /**
   * Construct and simulate a set_property_active transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pause or delist a property (active = false), or put it back on sale
   * (active = true). Admin-only. Delisting stops `purchase_shares` without
   * touching shares already sold.
   */
  set_property_active: (
    {
      admin,
      property_id,
      active,
    }: { admin: string; property_id: u64; active: boolean },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a withdraw_collateral transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Withdraw collateral a borrow position does not need.
   *
   * Blocked by the global and the per-pool pause, like `borrow`, but
   * allowed on an inactive pool so a borrower can release collateral the
   * position does not need while the pool winds down. Interest accrues
   * first. The position left after the withdrawal must pass the same two
   * checks `borrow` applies: debt value at or below collateral value times
   * the collateral factor, and a health factor of at least the minimum
   * `borrow` enforces. The position is valued through `value_position`, so
   * a stale, missing or guarded-out price rejects the call. Withdrawing all
   * collateral while debt remains always fails.
   *
   * Follows checks-effects-interactions: the position is written before the
   * token transfer.
   *
   * # Errors
   * * `ContractPaused` when the contract or the pool is paused.
   * * `InvalidAmount` when `amount <= 0`.
   * * `PositionNotFound` when `borrower` has no position in the pool.
   * * `InsufficientCollateral` when `amount` exceeds the position's collateral.
   * * `CollateralFactorExceeded` / `Heal
   */
  withdraw_collateral: (
    {
      borrower,
      pool_id,
      amount,
    }: { borrower: string; pool_id: string; amount: i128 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<BorrowPosition>>>;

  /**
   * Construct and simulate a get_deposit_position transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_deposit_position: (
    { user, pool_id }: { user: string; pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<DepositPosition>>;

  /**
   * Construct and simulate a grant_emergency_role transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  grant_emergency_role: (
    { admin, target }: { admin: string; target: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a set_pool_risk_params transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Update risk parameters for an existing pool.
   *
   * Accrues interest with the old reserve factor before applying changes.
   */
  set_pool_risk_params: (
    {
      caller,
      pool_id,
      collateral_factor,
      liquidation_threshold,
      liquidation_penalty,
      reserve_factor,
    }: {
      caller: string;
      pool_id: string;
      collateral_factor: i128;
      liquidation_threshold: i128;
      liquidation_penalty: i128;
      reserve_factor: u32;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a allow_pool_collateral transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Add `asset` to the collateral allowlist for `pool_id`.
   *
   * * `caller`  - Must be the contract admin.
   * * `pool_id` - The lending pool identifier.
   * * `asset`   - Collateral asset address to allow for new borrows.
   *
   * No-op if `asset` is already listed. Returns `PoolNotFound` when the pool
   * does not exist and `CollateralAllowlistFull` when the pool already has
   * `MAX_POOL_COLLATERAL_ASSETS` entries.
   */
  allow_pool_collateral: (
    {
      caller,
      pool_id,
      asset,
    }: { caller: string; pool_id: string; asset: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a get_investor_registry transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_investor_registry: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<string>>>;

  /**
   * Construct and simulate a get_min_position_debt transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the debt below which a liquidation may close the whole position.
   */
  get_min_position_debt: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<i128>>;

  /**
   * Construct and simulate a revoke_emergency_role transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  revoke_emergency_role: (
    { admin, target }: { admin: string; target: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a set_investor_registry transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  set_investor_registry: (
    { admin, registry }: { admin: string; registry: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a set_min_position_debt transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Configure the debt, in pool asset base units, below which a liquidation
   * may close the whole position regardless of the close factor.
   *
   * * `caller`            - Must be the contract admin.
   * * `min_position_debt` - Zero or a positive amount.
   */
  set_min_position_debt: (
    {
      caller,
      pool_id,
      min_position_debt,
    }: { caller: string; pool_id: string; min_position_debt: i128 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a get_available_liquidity transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_available_liquidity: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<i128>>;

  /**
   * Construct and simulate a get_oracle_asset_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the per-asset oracle guardrail configuration, if set.
   */
  get_oracle_asset_config: (
    { asset }: { asset: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Option<OracleAssetConfig>>>;

  /**
   * Construct and simulate a set_oracle_asset_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Configure oracle guardrails for a single asset.
   *
   * * `max_age`   – maximum acceptable price age in seconds (0 = use global max age).
   * * `min_price` – minimum normalized price (floor). Set to 0 to disable.
   * * `max_price` – maximum normalized price (ceiling). Set to 0 to disable.
   *
   * Panics with [`ContractError::InvalidOracleConfig`] for negative prices or
   * when both bounds are non-zero and `min_price >= max_price`.
   */
  set_oracle_asset_config: (
    {
      caller,
      asset,
      max_age,
      min_price,
      max_price,
    }: {
      caller: string;
      asset: string;
      max_age: u64;
      min_price: i128;
      max_price: i128;
    },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;
   * Construct and simulate a get_interest_rate_model transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the interest rate model for a pool.
   */
  get_interest_rate_model: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<InterestRateModel>>;

  /**
   * Construct and simulate a set_interest_rate_model transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Update the interest rate model for an existing pool.
   *
   * Accrues interest with the old model before applying changes.
   */
  set_interest_rate_model: (
    {
      caller,
      pool_id,
      model,
    }: { caller: string; pool_id: string; model: InterestRateModel },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a disallow_pool_collateral transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Remove `asset` from the collateral allowlist for `pool_id`.
   *
   * * `caller`  - Must be the contract admin.
   * * `pool_id` - The lending pool identifier.
   * * `asset`   - Collateral asset address to disallow for new borrows.
   *
   * Existing positions backed by `asset` remain repayable and liquidatable.
   * Returns `PoolNotFound` when the pool does not exist.
   */
  disallow_pool_collateral: (
    {
      caller,
      pool_id,
      asset,
    }: { caller: string; pool_id: string; asset: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Result<void>>>;

  /**
   * Construct and simulate a clear_oracle_asset_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Remove the per-asset oracle guardrail configuration for `asset`.
   */
  clear_oracle_asset_config: (
    { caller, asset }: { caller: string; asset: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a get_oracle_deviation_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the current oracle deviation guard configuration:
   * `(max_deviation_bps, records)`.
   */
  get_oracle_deviation_config: (
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<readonly [u32, u32]>>;

  /**
   * Construct and simulate a set_oracle_deviation_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Configure the oracle price deviation guard.
   *
   * * `max_deviation_bps` – maximum allowed deviation from the median of
   * recent records, in basis points. `0` disables the check (default).
   * When enabled it must be within `50..=5000`.
   * * `records` – number of earlier fresh records the reference median is
   * built from (does not count the latest record). When enabled it must
   * be within `3..=10`.
   */
  set_oracle_deviation_config: (
    {
      caller,
      max_deviation_bps,
      records,
    }: { caller: string; max_deviation_bps: u32; records: u32 },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;

  /**
   * Construct and simulate a get_pool_collateral_allowlist transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return the collateral assets currently allowed for new borrows on `pool_id`.
   */
  get_pool_collateral_allowlist: (
    { pool_id }: { pool_id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<Array<string>>>;
}
export class Client extends ContractClient {
  static override async deploy<T = Client>(
    /** Constructor/Initialization Args for the contract's `__constructor` method */
    { admin }: { admin: string },
    /** Options for initializing a Client as well as for calling a method, with extras specific to deploying. */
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
    return ContractClient.deploy({ admin }, options);
  }
  constructor(public override readonly options: ContractClientOptions) {
    super(
      new ContractSpec([
        "AAAAAgAAAApBc3NldCB0eXBlAAAAAAAAAAAABUFzc2V0AAAAAAAAAgAAAAEAAAAAAAAAB1N0ZWxsYXIAAAAAAQAAABMAAAABAAAAAAAAAAVPdGhlcgAAAAAAAAEAAAAR",
        "AAAAAQAAAC9QcmljZSBkYXRhIGZvciBhbiBhc3NldCBhdCBhIHNwZWNpZmljIHRpbWVzdGFtcAAAAAAAAAAACVByaWNlRGF0YQAAAAAAAAIAAAAAAAAABXByaWNlAAAAAAAACwAAAAAAAAAJdGltZXN0YW1wAAAAAAAABg==",
        "AAAAAAAAAb5SZXBheSBwYXJ0IG9yIGFsbCBvZiBhIGJvcnJvdyBwb3NpdGlvbidzIGRlYnQuCgpBIHBhcnRpYWwgcmVwYXltZW50IGxvd2VycyB0aGUgZGVidCBhbmQga2VlcHMgdGhlIHdob2xlIGNvbGxhdGVyYWwgaW4gdGhlCnBvc2l0aW9uLCBzbyB0aGUgaGVhbHRoIGZhY3RvciBpbXByb3ZlczsgYGNvbGxhdGVyYWxfcmVsZWFzZWRgIGlzIGAwYCBpbgp0aGUgcmV0dXJuIHZhbHVlIGFuZCBpbiB0aGUgcmVwYXkgZXZlbnQuIFJlcGF5aW5nIHRoZSBmdWxsIGRlYnQgKG9yIG1vcmUsCndoaWNoIGlzIGNsYW1wZWQgdG8gdGhlIGRlYnQpIGNsb3NlcyB0aGUgcG9zaXRpb24gYW5kIHJldHVybnMgYWxsIG9mIGl0cwpjb2xsYXRlcmFsLiBVc2UgYGFkZF9jb2xsYXRlcmFsYCBhbmQgYHdpdGhkcmF3X2NvbGxhdGVyYWxgIHRvIG1vdmUKY29sbGF0ZXJhbCB3aXRob3V0IGNoYW5naW5nIHRoZSBkZWJ0LgAAAAAABXJlcGF5AAAAAAAAAwAAAAAAAAAIYm9ycm93ZXIAAAATAAAAAAAAAAdwb29sX2lkAAAAABAAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAH0AAAAA5Cb3Jyb3dQb3NpdGlvbgAAAAAH0AAAAA1Db250cmFjdEVycm9yAAAA",
        "AAAAAAAAAAAAAAAGYm9ycm93AAAAAAAFAAAAAAAAAAhib3Jyb3dlcgAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAABBjb2xsYXRlcmFsX2Fzc2V0AAAAEwAAAAAAAAARY29sbGF0ZXJhbF9hbW91bnQAAAAAAAALAAAAAQAAA+kAAAfQAAAADkJvcnJvd1Bvc2l0aW9uAAAAAAfQAAAADUNvbnRyYWN0RXJyb3IAAAA=",
        "AAAAAAAAAAAAAAAHYXBwcm92ZQAAAAAEAAAAAAAAAAVvd25lcgAAAAAAABMAAAAAAAAAB3NwZW5kZXIAAAAAEwAAAAAAAAALcHJvcGVydHlfaWQAAAAABgAAAAAAAAAGYW1vdW50AAAAAAAGAAAAAA==",
        "AAAAAAAAAAAAAAAHZGVwb3NpdAAAAAADAAAAAAAAAAlkZXBvc2l0b3IAAAAAAAATAAAAAAAAAAdwb29sX2lkAAAAABAAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAAAgAAB9AAAAANQ29udHJhY3RFcnJvcgAAAA==",
        "AAAAAAAAAAAAAAAIZ2V0X3Bvb2wAAAABAAAAAAAAAAdwb29sX2lkAAAAABAAAAABAAAH0AAAAAtMZW5kaW5nUG9vbAA=",
        "AAAAAAAAAAAAAAAId2l0aGRyYXcAAAADAAAAAAAAAAlkZXBvc2l0b3IAAAAAAAATAAAAAAAAAAdwb29sX2lkAAAAABAAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAAAgAAB9AAAAANQ29udHJhY3RFcnJvcgAAAA==",
        "AAAAAAAABABMaXF1aWRhdGUgYW4gdW5kZXJ3YXRlciBib3Jyb3cgcG9zaXRpb24uCgpBIHBvc2l0aW9uIGlzIGVsaWdpYmxlIGZvciBsaXF1aWRhdGlvbiB3aGVuIGl0cyBoZWFsdGggZmFjdG9yIGRyb3BzIGJlbG93IDEuMAooaS5lLiBgaGVhbHRoX2ZhY3RvciA8IFBSRUNJU0lPTmApLiBUaGUgbGlxdWlkYXRvciByZXBheXMgYGRlYnRfdG9fY292ZXJgCm9mIHRoZSBib3Jyb3dlcidzIGRlYnQgYW5kIHJlY2VpdmVzIHRoZSBlcXVpdmFsZW50IGNvbGxhdGVyYWwgdmFsdWUgcGx1cyBhCmxpcXVpZGF0aW9uIHBlbmFsdHkgKGJvbnVzKS4KCiogVGhlIGNsb3NlIGZhY3RvciBjYXBzIHRoZSBkZWJ0IHJlcGFpZCBwZXIgY2FsbCwgdW5sZXNzIHRoZSBkZWJ0IGxlZnQKYWZ0ZXIgdGhhdCBjYXAgd291bGQgZmFsbCBiZWxvdyB0aGUgcG9vbCdzIG1pbmltdW0gcG9zaXRpb24gZGVidCwgaW4Kd2hpY2ggY2FzZSB0aGUgd2hvbGUgcG9zaXRpb24gY2FuIGJlIGNsb3NlZC4KKiBXaGVuIHRoZSBjb2xsYXRlcmFsIGNhbm5vdCBjb3ZlciB0aGUgcmVwYWlkIGRlYnQgcGx1cyBwZW5hbHR5LCBhbGwgb2YgaXQKaXMgc2VpemVkIGFuZCBgZGVidF90b19jb3ZlcmAgaXMgbG93ZXJlZCB0byB3aGF0IHRoYXQgY29sbGF0ZXJhbCBwYXlzCmZvciwgc28gdGhlIGxpcXVpZGF0b3IgbmV2ZXIgcGF5cyBtb3JlIHRoYW4gdGhlIHZhbHVlIHJlY2VpdmVkLgoqIFdoZW4gbm8gY29sbGF0ZXJhbCBpcyBsZWZ0IGFuZCBkZWJ0IHJlbWFpbnMsIHRoYXQgZGVidCBpcyB3cml0dGVuIG9mZjoKcmVzZXJ2ZXMgYWJzb3JiIGl0IGZpcnN0IGFuZCBkZXBvc2l0b3JzIHNoYXJlIHRoZSByZXN0IHRocm91Z2ggdGhlCnN1cHBseSBpbmRleC4gVGhlIHBvc2l0aW9uIGlzIGNsb3NlZCBpbiB0aGUgc2FtZSBjYWxsLgoKIyBBcmd1bWVudHMKKiBgbGlxdWlkYXRvcmAgICAgICAgLSBBZGRyZXNzIG9mIHRoZSBhY2NvdW50IHBlcmZvcm1pbmcgdGhlIGxpcXVpZGF0aW9uLgoqIGBwb29sX2lkYCAgICAgICAgICAtIFRoZSBsZW5kaW5nIHBvb2wgaWRlbnRpZmllAAAACWxpcXVpZGF0ZQAAAAAAAAQAAAAAAAAACmxpcXVpZGF0b3IAAAAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAQYm9ycm93ZXJfYWRkcmVzcwAAABMAAAAAAAAADWRlYnRfdG9fY292ZXIAAAAAAAALAAAAAQAAA+kAAAfQAAAADkJvcnJvd1Bvc2l0aW9uAAAAAAfQAAAADUNvbnRyYWN0RXJyb3IAAAA=",
        "AAAAAAAAAJZQYXVzZSBhIHNpbmdsZSBsZW5kaW5nIHBvb2wsIGluZGVwZW5kZW50IG9mIHRoZSBnbG9iYWwgZW1lcmdlbmN5IHBhdXNlLgpHYXRlZCB0aGUgc2FtZSB3YXkgYXMgYGVtZXJnZW5jeV9wYXVzZWA6IGFkbWluLCBgUGF1c2VyYCwgb3IgYEVtZXJnZW5jeUd1YXJkYC4AAAAAAApwYXVzZV9wb29sAAAAAAACAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAA=",
        "AAAAAAAAAAAAAAAKc2V0X29yYWNsZQAAAAAAAgAAAAAAAAAOb3JhY2xlX2FkZHJlc3MAAAAAABMAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAA=",
        "AAAAAAAAAAAAAAALYnVybl9zaGFyZXMAAAAAAwAAAAAAAAAFb3duZXIAAAAAAAATAAAAAAAAAAtwcm9wZXJ0eV9pZAAAAAAGAAAAAAAAAAZhbW91bnQAAAAAAAYAAAAA",
        "AAAAAAAAAAAAAAALY3JlYXRlX3Bvb2wAAAAACgAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAAdwb29sX2lkAAAAABAAAAAAAAAABG5hbWUAAAAQAAAAAAAAAAVhc3NldAAAAAAAABAAAAAAAAAADWFzc2V0X2FkZHJlc3MAAAAAAAATAAAAAAAAABFjb2xsYXRlcmFsX2ZhY3RvcgAAAAAAAAsAAAAAAAAAFWxpcXVpZGF0aW9uX3RocmVzaG9sZAAAAAAAAAsAAAAAAAAAE2xpcXVpZGF0aW9uX3BlbmFsdHkAAAAACwAAAAAAAAAMY2xvc2VfZmFjdG9yAAAACwAAAAAAAAAOcmVzZXJ2ZV9mYWN0b3IAAAAAAAQAAAABAAAD6QAAAAIAAAfQAAAADUNvbnRyYWN0RXJyb3IAAAA=",
        "AAAAAAAAAAAAAAALZ2V0X2JhbGFuY2UAAAAAAgAAAAAAAAALcHJvcGVydHlfaWQAAAAABgAAAAAAAAAFb3duZXIAAAAAAAATAAAAAQAAAAY=",
        "AAAAAAAAAAAAAAALbWludF9zaGFyZXMAAAAABAAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAAtwcm9wZXJ0eV9pZAAAAAAGAAAAAAAAAAlyZWNpcGllbnQAAAAAAAATAAAAAAAAAAZhbW91bnQAAAAAAAYAAAAA",
        "AAAAAAAAAAAAAAAMZ2V0X3Jlc2VydmVzAAAAAQAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAQAAAAs=",
        "AAAAAAAAAEJVbnBhdXNlIGEgc2luZ2xlIGxlbmRpbmcgcG9vbCBwcmV2aW91c2x5IHBhdXNlZCB3aXRoIGBwYXVzZV9wb29sYC4AAAAAAAx1bnBhdXNlX3Bvb2wAAAACAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAA=",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAEAAAAAAAAABWFkbWluAAAAAAAAEwAAAAA=",
        "AAAAAAAAAAAAAAANZ2V0X2FsbG93YW5jZQAAAAAAAAMAAAAAAAAAC3Byb3BlcnR5X2lkAAAAAAYAAAAAAAAABW93bmVyAAAAAAAAEwAAAAAAAAAHc3BlbmRlcgAAAAATAAAAAQAAAAY=",
        "AAAAAAAAAXhMaXN0IGEgcHJvcGVydHkgZm9yIHNhbGUgYW5kIG9wZW4gaXQgZm9yIGBwdXJjaGFzZV9zaGFyZXNgLgoKU3RvcmVzIHRoZSBwcm9wZXJ0eSBtZXRhZGF0YSwgbWFya3MgaXQgdmVyaWZpZWQsIGFuZCByZWNvcmRzIHRoZSBzYWxlCnBhcmFtZXRlcnMgKHByaWNlIHBlciBzaGFyZSwgc2hhcmVzIGZvciBzYWxlIGFuZCB0aGUgYWNjZXB0ZWQgcGF5bWVudAp0b2tlbikgaW4gcGVyc2lzdGVudCBzdG9yYWdlLiBEaXNwbGF5IG1ldGFkYXRhIHN1Y2ggYXMgdGhlIG5hbWUgbGl2ZXMgaW4KdGhlIEFQSSBkYXRhYmFzZTsgdGhlIGNoYWluIGtlZXBzIG9ubHkgdGhlIG1pbmltYWwgZmllbGRzIHRoaXMgY29udHJhY3QKbmVlZHMsIGtleWVkIGJ5IGBwcm9wZXJ0eV9pZGAuAAAADWxpc3RfcHJvcGVydHkAAAAAAAAGAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAAC3Byb3BlcnR5X2lkAAAAAAYAAAAAAAAABW93bmVyAAAAAAAAEwAAAAAAAAAPcHJpY2VfcGVyX3NoYXJlAAAAAAsAAAAAAAAAD3NoYXJlc19mb3Jfc2FsZQAAAAAGAAAAAAAAAA1wYXltZW50X3Rva2VuAAAAAAAAEwAAAAA=",
        "AAAAAAAAAAAAAAANdHJhbnNmZXJfZnJvbQAAAAAAAAUAAAAAAAAAB3NwZW5kZXIAAAAAEwAAAAAAAAAEZnJvbQAAABMAAAAAAAAAAnRvAAAAAAATAAAAAAAAAAtwcm9wZXJ0eV9pZAAAAAAGAAAAAAAAAAZhbW91bnQAAAAAAAYAAAAA",
        "AAAAAAAAAiBBZGQgY29sbGF0ZXJhbCB0byBhbiBleGlzdGluZyBib3Jyb3cgcG9zaXRpb24gd2l0aG91dCBib3Jyb3dpbmcgbW9yZS4KClRoaXMgb25seSBsb3dlcnMgdGhlIHBvc2l0aW9uJ3Mgcmlzaywgc28sIGxpa2UgYHJlcGF5YCwgaXQgaXMgZGVsaWJlcmF0ZWx5Cm5vdCBnYXRlZCBieSB0aGUgZ2xvYmFsIG9yIHRoZSBwZXItcG9vbCBwYXVzZSwgYW5kIGl0IG5lZWRzIG5vIG9yYWNsZQpwcmljZS4gVGhlIGNvbGxhdGVyYWwgaXMgdGhlIHBvc2l0aW9uJ3Mgb3duIGBjb2xsYXRlcmFsX2Fzc2V0YC4KCkZvbGxvd3MgY2hlY2tzLWVmZmVjdHMtaW50ZXJhY3Rpb25zOiB0aGUgcG9zaXRpb24gaXMgd3JpdHRlbiBiZWZvcmUgdGhlCnRva2VuIHRyYW5zZmVyLgoKIyBFcnJvcnMKKiBgSW52YWxpZEFtb3VudGAgd2hlbiBgYW1vdW50IDw9IDBgLgoqIGBQb3NpdGlvbk5vdEZvdW5kYCB3aGVuIGBib3Jyb3dlcmAgaGFzIG5vIHBvc2l0aW9uIGluIHRoZSBwb29sLgoqIGBCYWxhbmNlT3ZlcmZsb3dgIHdoZW4gdGhlIG5ldyBjb2xsYXRlcmFsIGFtb3VudCBvdmVyZmxvd3MuAAAADmFkZF9jb2xsYXRlcmFsAAAAAAADAAAAAAAAAAhib3Jyb3dlcgAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAQAAA+kAAAfQAAAADkJvcnJvd1Bvc2l0aW9uAAAAAAfQAAAADUNvbnRyYWN0RXJyb3IAAAA=",
        "AAAAAAAAAAAAAAAPYWNjcnVlX2ludGVyZXN0AAAAAAEAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAEAAAPpAAAAAgAAB9AAAAANQ29udHJhY3RFcnJvcgAAAA==",
        "AAAAAAAAAAAAAAAPY2FuY2VsX3JlY292ZXJ5AAAAAAEAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAA=",
        "AAAAAAAAAAAAAAAPZW1lcmdlbmN5X3BhdXNlAAAAAAEAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAA=",
        "AAAAAAAAAAAAAAAPcHVyY2hhc2Vfc2hhcmVzAAAAAAQAAAAAAAAABWJ1eWVyAAAAAAAAEwAAAAAAAAALcHJvcGVydHlfaWQAAAAABgAAAAAAAAAGYW1vdW50AAAAAAAGAAAAAAAAAA1wYXltZW50X3Rva2VuAAAAAAAAEwAAAAA=",
        "AAAAAAAAArxBY3RpdmF0ZSBvciBkZWFjdGl2YXRlIGEgbGVuZGluZyBwb29sLgoKRGVhY3RpdmF0aW5nIGEgcG9vbCByZXRpcmVzIGl0IGZvciBuZXcgYnVzaW5lc3M6IGBkZXBvc2l0YCBhbmQgYGJvcnJvd2AKZmFpbCB3aXRoIGBQb29sSW5hY3RpdmVgLCB3aGlsZSBldmVyeSBleGl0IHN0YXlzIG9wZW4gc28gZXhpc3RpbmcKcG9zaXRpb25zIGNhbiB3aW5kIGRvd24uIGB3aXRoZHJhd2AsIGByZXBheWAsIGBsaXF1aWRhdGVgLApgd2l0aGRyYXdfcmVzZXJ2ZXNgLCBgYWRkX2NvbGxhdGVyYWxgLCBgd2l0aGRyYXdfY29sbGF0ZXJhbGAsCmBhY2NydWVfaW50ZXJlc3RgIGFuZCB0aGUgdmlld3MgZG8gbm90IGRlcGVuZCBvbiBgaXNfYWN0aXZlYC4KUmVhY3RpdmF0aW5nIHRoZSBwb29sIHJlc3RvcmVzIGV2ZXJ5IG9wZXJhdGlvbi4gVGhlIGdsb2JhbCBwYXVzZSBhbmQKdGhlIHBlci1wb29sIHBhdXNlIGtlZXAgYXBwbHlpbmcgb24gdG9wIG9mIHRoaXMgc3dpdGNoLgoKRW1pdHMgYHBvb2xfdXBkYXRlZGAgd2l0aCBwYXJhbWV0ZXIgYGlzX2FjdGl2ZWAgYW5kIHRoZSBvbGQgYW5kIG5ldwpzdGF0ZSBhcyBgMGAgb3IgYDFgLgoKIyBFcnJvcnMKKiBQYW5pY3Mgd2l0aCBgb25seSBhZG1pbmAgd2hlbiBgY2FsbGVyYCBpcyBub3QgdGhlIGNvbnRyYWN0IGFkbWluLgoqIGBQb29sTm90Rm91bmRgIHdoZW4gdGhlIHBvb2wgZG9lcyBub3QgZXhpc3QuAAAAD3NldF9wb29sX2FjdGl2ZQAAAAADAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAGYWN0aXZlAAAAAAABAAAAAQAAA+kAAAACAAAH0AAAAA1Db250cmFjdEVycm9yAAAA",
        "AAAAAAAAAAAAAAAPdHJhbnNmZXJfc2hhcmVzAAAAAAQAAAAAAAAABGZyb20AAAATAAAAAAAAAAJ0bwAAAAAAEwAAAAAAAAALcHJvcGVydHlfaWQAAAAABgAAAAAAAAAGYW1vdW50AAAAAAAGAAAAAA==",
        "AAAAAAAAAAAAAAAQZXhlY3V0ZV9yZWNvdmVyeQAAAAEAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAA=",
        "AAAAAAAAAAAAAAAQZ2V0X3RvdGFsX3NoYXJlcwAAAAEAAAAAAAAAC3Byb3BlcnR5X2lkAAAAAAYAAAABAAAABg==",
        "AAAAAAAAAAAAAAAQZ2V0X3VzZXJfYm9ycm93cwAAAAEAAAAAAAAABHVzZXIAAAATAAAAAQAAA+oAAAAQ",
        "AAAAAAAAARlDb25maWd1cmUgdGhlIGNsb3NlIGZhY3RvciBmb3IgYSBwb29sIC0gbWF4ICUgb2YgZGVidCBsaXF1aWRhdGFibGUgcGVyIHR4LgoKKiBgcG9vbF9pZGAgICAgICAgICDigJMgVGhlIGxlbmRpbmcgcG9vbCBpZGVudGlmaWVyLgoqIGBuZXdfY2xvc2VfZmFjdG9yYCDigJMgTmV3IGNsb3NlIGZhY3RvciBpbiBQUkVDSVNJT04gdW5pdHMgKGUuZy4sIDUwJSA9IDUwMF8wMDBfMDAwXzAwMF8wMDBfMDAwKS4KKiBgY2FsbGVyYCAgICAgICAgICAg4oCTIE11c3QgYmUgdGhlIGNvbnRyYWN0IGFkbWluLgAAAAAAABBzZXRfY2xvc2VfZmFjdG9yAAAAAwAAAAAAAAAGY2FsbGVyAAAAAAATAAAAAAAAAAdwb29sX2lkAAAAABAAAAAAAAAAEG5ld19jbG9zZV9mYWN0b3IAAAALAAAAAA==",
        "AAAAAAAAAQdDYWxjdWxhdGUgdGhlIGN1cnJlbnQgaGVhbHRoIGZhY3RvciBmb3IgYSBib3Jyb3cgcG9zaXRpb24uCgpSZXR1cm5zIHRoZSBoZWFsdGggZmFjdG9yIGluIFBSRUNJU0lPTiB1bml0cyAoMS4wID0gUFJFQ0lTSU9OKS4KQSB2YWx1ZSBiZWxvdyBQUkVDSVNJT04gbWVhbnMgdGhlIHBvc2l0aW9uIGlzIHVuZGVyd2F0ZXIgYW5kIGVsaWdpYmxlCmZvciBsaXF1aWRhdGlvbi4gVGhpcyBpcyBhIHJlYWQtb25seSB2aWV3IHRoYXQgZG9lcyBub3QgbW9kaWZ5IHN0YXRlLgAAAAARZ2V0X2hlYWx0aF9mYWN0b3IAAAAAAAACAAAAAAAAAAR1c2VyAAAAEwAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAQAAA+kAAAALAAAH0AAAAA1Db250cmFjdEVycm9yAAAA",
        "AAAAAAAAAEdSZXR1cm4gdGhlIGN1cnJlbnQgb3JhY2xlIGd1YXJkcmFpbCBwYXJhbWV0ZXJzOiBgKG1heF9hZ2UsIG1pbl9wcmljZSlgLgAAAAARZ2V0X29yYWNsZV9jb25maWcAAAAAAAAAAAAAAQAAA+0AAAACAAAABgAAAAs=",
        "AAAAAAAAAAAAAAARZ2V0X3RvdGFsX2JvcnJvd3MAAAAAAAABAAAAAAAAAAdwb29sX2lkAAAAABAAAAABAAAACw==",
        "AAAAAAAAAAAAAAARZ2V0X3VzZXJfZGVwb3NpdHMAAAAAAAABAAAAAAAAAAR1c2VyAAAAEwAAAAEAAAPqAAAAEA==",
        "AAAAAAAAAAAAAAARc2NoZWR1bGVfcmVjb3ZlcnkAAAAAAAABAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAA",
        "AAAAAAAAAMJDb25maWd1cmUgb3JhY2xlIGd1YXJkcmFpbCBwYXJhbWV0ZXJzLgoKKiBgbWF4X2FnZWAgICDigJMgbWF4aW11bSBhY2NlcHRhYmxlIHByaWNlIGFnZSBpbiBzZWNvbmRzICgwID0gdXNlIGRlZmF1bHQgMzYwMCkuCiogYG1pbl9wcmljZWAg4oCTIG1pbmltdW0gbm9ybWFsaXplZCBwcmljZSAoZmxvb3IpLiBTZXQgdG8gMCB0byBkaXNhYmxlLgAAAAAAEXNldF9vcmFjbGVfY29uZmlnAAAAAAAAAwAAAAAAAAAGY2FsbGVyAAAAAAATAAAAAAAAAAdtYXhfYWdlAAAAAAYAAAAAAAAACW1pbl9wcmljZQAAAAAAAAsAAAAA",
        "AAAAAAAAAAAAAAARd2l0aGRyYXdfcmVzZXJ2ZXMAAAAAAAAEAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAACdG8AAAAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAAAgAAB9AAAAANQ29udHJhY3RFcnJvcgAAAA==",
        "AAAAAAAAAAAAAAASZ2V0X2ludGVyZXN0X2luZGV4AAAAAAABAAAAAAAAAAdwb29sX2lkAAAAABAAAAABAAAACw==",
        "AAAAAAAAAAAAAAASZ2V0X3RvdGFsX2RlcG9zaXRzAAAAAAABAAAAAAAAAAdwb29sX2lkAAAAABAAAAABAAAACw==",
        "AAAAAAAAAAAAAAATZ2V0X2JvcnJvd19wb3NpdGlvbgAAAAACAAAAAAAAAAR1c2VyAAAAEwAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAQAAB9AAAAAOQm9ycm93UG9zaXRpb24AAA==",
        "AAAAAAAAAKhQYXVzZSBvciBkZWxpc3QgYSBwcm9wZXJ0eSAoYWN0aXZlID0gZmFsc2UpLCBvciBwdXQgaXQgYmFjayBvbiBzYWxlCihhY3RpdmUgPSB0cnVlKS4gQWRtaW4tb25seS4gRGVsaXN0aW5nIHN0b3BzIGBwdXJjaGFzZV9zaGFyZXNgIHdpdGhvdXQKdG91Y2hpbmcgc2hhcmVzIGFscmVhZHkgc29sZC4AAAATc2V0X3Byb3BlcnR5X2FjdGl2ZQAAAAADAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAAC3Byb3BlcnR5X2lkAAAAAAYAAAAAAAAABmFjdGl2ZQAAAAAAAQAAAAA=",
        "AAAAAAAABABXaXRoZHJhdyBjb2xsYXRlcmFsIGEgYm9ycm93IHBvc2l0aW9uIGRvZXMgbm90IG5lZWQuCgpCbG9ja2VkIGJ5IHRoZSBnbG9iYWwgYW5kIHRoZSBwZXItcG9vbCBwYXVzZSwgbGlrZSBgYm9ycm93YCwgYnV0CmFsbG93ZWQgb24gYW4gaW5hY3RpdmUgcG9vbCBzbyBhIGJvcnJvd2VyIGNhbiByZWxlYXNlIGNvbGxhdGVyYWwgdGhlCnBvc2l0aW9uIGRvZXMgbm90IG5lZWQgd2hpbGUgdGhlIHBvb2wgd2luZHMgZG93bi4gSW50ZXJlc3QgYWNjcnVlcwpmaXJzdC4gVGhlIHBvc2l0aW9uIGxlZnQgYWZ0ZXIgdGhlIHdpdGhkcmF3YWwgbXVzdCBwYXNzIHRoZSBzYW1lIHR3bwpjaGVja3MgYGJvcnJvd2AgYXBwbGllczogZGVidCB2YWx1ZSBhdCBvciBiZWxvdyBjb2xsYXRlcmFsIHZhbHVlIHRpbWVzCnRoZSBjb2xsYXRlcmFsIGZhY3RvciwgYW5kIGEgaGVhbHRoIGZhY3RvciBvZiBhdCBsZWFzdCB0aGUgbWluaW11bQpgYm9ycm93YCBlbmZvcmNlcy4gVGhlIHBvc2l0aW9uIGlzIHZhbHVlZCB0aHJvdWdoIGB2YWx1ZV9wb3NpdGlvbmAsIHNvCmEgc3RhbGUsIG1pc3Npbmcgb3IgZ3VhcmRlZC1vdXQgcHJpY2UgcmVqZWN0cyB0aGUgY2FsbC4gV2l0aGRyYXdpbmcgYWxsCmNvbGxhdGVyYWwgd2hpbGUgZGVidCByZW1haW5zIGFsd2F5cyBmYWlscy4KCkZvbGxvd3MgY2hlY2tzLWVmZmVjdHMtaW50ZXJhY3Rpb25zOiB0aGUgcG9zaXRpb24gaXMgd3JpdHRlbiBiZWZvcmUgdGhlCnRva2VuIHRyYW5zZmVyLgoKIyBFcnJvcnMKKiBgQ29udHJhY3RQYXVzZWRgIHdoZW4gdGhlIGNvbnRyYWN0IG9yIHRoZSBwb29sIGlzIHBhdXNlZC4KKiBgSW52YWxpZEFtb3VudGAgd2hlbiBgYW1vdW50IDw9IDBgLgoqIGBQb3NpdGlvbk5vdEZvdW5kYCB3aGVuIGBib3Jyb3dlcmAgaGFzIG5vIHBvc2l0aW9uIGluIHRoZSBwb29sLgoqIGBJbnN1ZmZpY2llbnRDb2xsYXRlcmFsYCB3aGVuIGBhbW91bnRgIGV4Y2VlZHMgdGhlIHBvc2l0aW9uJ3MgY29sbGF0ZXJhbC4KKiBgQ29sbGF0ZXJhbEZhY3RvckV4Y2VlZGVkYCAvIGBIZWFsAAAAE3dpdGhkcmF3X2NvbGxhdGVyYWwAAAAAAwAAAAAAAAAIYm9ycm93ZXIAAAATAAAAAAAAAAdwb29sX2lkAAAAABAAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAH0AAAAA5Cb3Jyb3dQb3NpdGlvbgAAAAAH0AAAAA1Db250cmFjdEVycm9yAAAA",
        "AAAAAAAAAAAAAAAUZ2V0X2RlcG9zaXRfcG9zaXRpb24AAAACAAAAAAAAAAR1c2VyAAAAEwAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAQAAB9AAAAAPRGVwb3NpdFBvc2l0aW9uAA==",
        "AAAAAAAAAAAAAAAUZ3JhbnRfZW1lcmdlbmN5X3JvbGUAAAACAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAABnRhcmdldAAAAAAAEwAAAAA=",
        "AAAAAAAAAHNVcGRhdGUgcmlzayBwYXJhbWV0ZXJzIGZvciBhbiBleGlzdGluZyBwb29sLgoKQWNjcnVlcyBpbnRlcmVzdCB3aXRoIHRoZSBvbGQgcmVzZXJ2ZSBmYWN0b3IgYmVmb3JlIGFwcGx5aW5nIGNoYW5nZXMuAAAAABRzZXRfcG9vbF9yaXNrX3BhcmFtcwAAAAYAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAAAAABFjb2xsYXRlcmFsX2ZhY3RvcgAAAAAAAAsAAAAAAAAAFWxpcXVpZGF0aW9uX3RocmVzaG9sZAAAAAAAAAsAAAAAAAAAE2xpcXVpZGF0aW9uX3BlbmFsdHkAAAAACwAAAAAAAAAOcmVzZXJ2ZV9mYWN0b3IAAAAAAAQAAAABAAAD6QAAAAIAAAfQAAAADUNvbnRyYWN0RXJyb3IAAAA=",
        "AAAAAAAAAYRBZGQgYGFzc2V0YCB0byB0aGUgY29sbGF0ZXJhbCBhbGxvd2xpc3QgZm9yIGBwb29sX2lkYC4KCiogYGNhbGxlcmAgIC0gTXVzdCBiZSB0aGUgY29udHJhY3QgYWRtaW4uCiogYHBvb2xfaWRgIC0gVGhlIGxlbmRpbmcgcG9vbCBpZGVudGlmaWVyLgoqIGBhc3NldGAgICAtIENvbGxhdGVyYWwgYXNzZXQgYWRkcmVzcyB0byBhbGxvdyBmb3IgbmV3IGJvcnJvd3MuCgpOby1vcCBpZiBgYXNzZXRgIGlzIGFscmVhZHkgbGlzdGVkLiBSZXR1cm5zIGBQb29sTm90Rm91bmRgIHdoZW4gdGhlIHBvb2wKZG9lcyBub3QgZXhpc3QgYW5kIGBDb2xsYXRlcmFsQWxsb3dsaXN0RnVsbGAgd2hlbiB0aGUgcG9vbCBhbHJlYWR5IGhhcwpgTUFYX1BPT0xfQ09MTEFURVJBTF9BU1NFVFNgIGVudHJpZXMuAAAAFWFsbG93X3Bvb2xfY29sbGF0ZXJhbAAAAAAAAAMAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAAAAAAVhc3NldAAAAAAAABMAAAABAAAD6QAAAAIAAAfQAAAADUNvbnRyYWN0RXJyb3IAAAA=",
        "AAAAAAAAAAAAAAAVZ2V0X2ludmVzdG9yX3JlZ2lzdHJ5AAAAAAAAAAAAAAEAAAPoAAAAEw==",
        "AAAAAAAAAEdSZXR1cm4gdGhlIGRlYnQgYmVsb3cgd2hpY2ggYSBsaXF1aWRhdGlvbiBtYXkgY2xvc2UgdGhlIHdob2xlIHBvc2l0aW9uLgAAAAAVZ2V0X21pbl9wb3NpdGlvbl9kZWJ0AAAAAAAAAQAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAQAAAAs=",
        "AAAAAAAAAAAAAAAVcmV2b2tlX2VtZXJnZW5jeV9yb2xlAAAAAAAAAgAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAAZ0YXJnZXQAAAAAABMAAAAA",
        "AAAAAAAAAAAAAAAVc2V0X2ludmVzdG9yX3JlZ2lzdHJ5AAAAAAAAAgAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAAhyZWdpc3RyeQAAABMAAAAA",
        "AAAAAAAAAOxDb25maWd1cmUgdGhlIGRlYnQsIGluIHBvb2wgYXNzZXQgYmFzZSB1bml0cywgYmVsb3cgd2hpY2ggYSBsaXF1aWRhdGlvbgptYXkgY2xvc2UgdGhlIHdob2xlIHBvc2l0aW9uIHJlZ2FyZGxlc3Mgb2YgdGhlIGNsb3NlIGZhY3Rvci4KCiogYGNhbGxlcmAgICAgICAgICAgICAtIE11c3QgYmUgdGhlIGNvbnRyYWN0IGFkbWluLgoqIGBtaW5fcG9zaXRpb25fZGVidGAgLSBaZXJvIG9yIGEgcG9zaXRpdmUgYW1vdW50LgAAABVzZXRfbWluX3Bvc2l0aW9uX2RlYnQAAAAAAAADAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAARbWluX3Bvc2l0aW9uX2RlYnQAAAAAAAALAAAAAA==",
        "AAAAAAAAAAAAAAAXZ2V0X2F2YWlsYWJsZV9saXF1aWRpdHkAAAAAAQAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAQAAAAs=",
        "AAAAAAAAADxSZXR1cm4gdGhlIHBlci1hc3NldCBvcmFjbGUgZ3VhcmRyYWlsIGNvbmZpZ3VyYXRpb24sIGlmIHNldC4AAAAXZ2V0X29yYWNsZV9hc3NldF9jb25maWcAAAAAAQAAAAAAAAAFYXNzZXQAAAAAAAATAAAAAQAAA+gAAAfQAAAAEU9yYWNsZUFzc2V0Q29uZmlnAAAA",
        "AAAAAAAAAZ9Db25maWd1cmUgb3JhY2xlIGd1YXJkcmFpbHMgZm9yIGEgc2luZ2xlIGFzc2V0LgoKKiBgbWF4X2FnZWAgICDigJMgbWF4aW11bSBhY2NlcHRhYmxlIHByaWNlIGFnZSBpbiBzZWNvbmRzICgwID0gdXNlIGdsb2JhbCBtYXggYWdlKS4KKiBgbWluX3ByaWNlYCDigJMgbWluaW11bSBub3JtYWxpemVkIHByaWNlIChmbG9vcikuIFNldCB0byAwIHRvIGRpc2FibGUuCiogYG1heF9wcmljZWAg4oCTIG1heGltdW0gbm9ybWFsaXplZCBwcmljZSAoY2VpbGluZykuIFNldCB0byAwIHRvIGRpc2FibGUuCgpQYW5pY3Mgd2l0aCBbYENvbnRyYWN0RXJyb3I6OkludmFsaWRPcmFjbGVDb25maWdgXSBmb3IgbmVnYXRpdmUgcHJpY2VzIG9yCndoZW4gYm90aCBib3VuZHMgYXJlIG5vbi16ZXJvIGFuZCBgbWluX3ByaWNlID49IG1heF9wcmljZWAuAAAAABdzZXRfb3JhY2xlX2Fzc2V0X2NvbmZpZwAAAAAFAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAABWFzc2V0AAAAAAAAEwAAAAAAAAAHbWF4X2FnZQAAAAAGAAAAAAAAAAltaW5fcHJpY2UAAAAAAAALAAAAAAAAAAltYXhfcHJpY2UAAAAAAAALAAAAAA==",
        "AAAAAAAAACpSZXR1cm4gdGhlIGludGVyZXN0IHJhdGUgbW9kZWwgZm9yIGEgcG9vbC4AAAAAABdnZXRfaW50ZXJlc3RfcmF0ZV9tb2RlbAAAAAABAAAAAAAAAAdwb29sX2lkAAAAABAAAAABAAAH0AAAABFJbnRlcmVzdFJhdGVNb2RlbAAAAA==",
        "AAAAAAAAAHJVcGRhdGUgdGhlIGludGVyZXN0IHJhdGUgbW9kZWwgZm9yIGFuIGV4aXN0aW5nIHBvb2wuCgpBY2NydWVzIGludGVyZXN0IHdpdGggdGhlIG9sZCBtb2RlbCBiZWZvcmUgYXBwbHlpbmcgY2hhbmdlcy4AAAAAABdzZXRfaW50ZXJlc3RfcmF0ZV9tb2RlbAAAAAADAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAFbW9kZWwAAAAAAAfQAAAAEUludGVyZXN0UmF0ZU1vZGVsAAAAAAAAAQAAA+kAAAACAAAH0AAAAA1Db250cmFjdEVycm9yAAAA",
        "AAAAAAAAAVNSZW1vdmUgYGFzc2V0YCBmcm9tIHRoZSBjb2xsYXRlcmFsIGFsbG93bGlzdCBmb3IgYHBvb2xfaWRgLgoKKiBgY2FsbGVyYCAgLSBNdXN0IGJlIHRoZSBjb250cmFjdCBhZG1pbi4KKiBgcG9vbF9pZGAgLSBUaGUgbGVuZGluZyBwb29sIGlkZW50aWZpZXIuCiogYGFzc2V0YCAgIC0gQ29sbGF0ZXJhbCBhc3NldCBhZGRyZXNzIHRvIGRpc2FsbG93IGZvciBuZXcgYm9ycm93cy4KCkV4aXN0aW5nIHBvc2l0aW9ucyBiYWNrZWQgYnkgYGFzc2V0YCByZW1haW4gcmVwYXlhYmxlIGFuZCBsaXF1aWRhdGFibGUuClJldHVybnMgYFBvb2xOb3RGb3VuZGAgd2hlbiB0aGUgcG9vbCBkb2VzIG5vdCBleGlzdC4AAAAAGGRpc2FsbG93X3Bvb2xfY29sbGF0ZXJhbAAAAAMAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAAAAAAVhc3NldAAAAAAAABMAAAABAAAD6QAAAAIAAAfQAAAADUNvbnRyYWN0RXJyb3IAAAA=",
        "AAAAAAAAAEBSZW1vdmUgdGhlIHBlci1hc3NldCBvcmFjbGUgZ3VhcmRyYWlsIGNvbmZpZ3VyYXRpb24gZm9yIGBhc3NldGAuAAAAGWNsZWFyX29yYWNsZV9hc3NldF9jb25maWcAAAAAAAACAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAABWFzc2V0AAAAAAAAEwAAAAA=",
        "AAAAAAAAAFhSZXR1cm4gdGhlIGN1cnJlbnQgb3JhY2xlIGRldmlhdGlvbiBndWFyZCBjb25maWd1cmF0aW9uOgpgKG1heF9kZXZpYXRpb25fYnBzLCByZWNvcmRzKWAuAAAAG2dldF9vcmFjbGVfZGV2aWF0aW9uX2NvbmZpZwAAAAAAAAAAAQAAA+0AAAACAAAABAAAAAQ=",
        "AAAAAAAAAYJDb25maWd1cmUgdGhlIG9yYWNsZSBwcmljZSBkZXZpYXRpb24gZ3VhcmQuCgoqIGBtYXhfZGV2aWF0aW9uX2Jwc2Ag4oCTIG1heGltdW0gYWxsb3dlZCBkZXZpYXRpb24gZnJvbSB0aGUgbWVkaWFuIG9mCnJlY2VudCByZWNvcmRzLCBpbiBiYXNpcyBwb2ludHMuIGAwYCBkaXNhYmxlcyB0aGUgY2hlY2sgKGRlZmF1bHQpLgpXaGVuIGVuYWJsZWQgaXQgbXVzdCBiZSB3aXRoaW4gYDUwLi49NTAwMGAuCiogYHJlY29yZHNgIOKAkyBudW1iZXIgb2YgZWFybGllciBmcmVzaCByZWNvcmRzIHRoZSByZWZlcmVuY2UgbWVkaWFuIGlzCmJ1aWx0IGZyb20gKGRvZXMgbm90IGNvdW50IHRoZSBsYXRlc3QgcmVjb3JkKS4gV2hlbiBlbmFibGVkIGl0IG11c3QKYmUgd2l0aGluIGAzLi49MTBgLgAAAAAAG3NldF9vcmFjbGVfZGV2aWF0aW9uX2NvbmZpZwAAAAADAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAEW1heF9kZXZpYXRpb25fYnBzAAAAAAAABAAAAAAAAAAHcmVjb3JkcwAAAAAEAAAAAA==",
        "AAAAAAAAAExSZXR1cm4gdGhlIGNvbGxhdGVyYWwgYXNzZXRzIGN1cnJlbnRseSBhbGxvd2VkIGZvciBuZXcgYm9ycm93cyBvbiBgcG9vbF9pZGAuAAAAHWdldF9wb29sX2NvbGxhdGVyYWxfYWxsb3dsaXN0AAAAAAAAAQAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAQAAA+oAAAAT",
        "AAAABAAAAAAAAAAAAAAADUNvbnRyYWN0RXJyb3IAAAAAAAAzAAAAAAAAAAhOb3RBZG1pbgAAAAEAAAAAAAAAD05vdFBlbmRpbmdBZG1pbgAAAAACAAAAAAAAABJBbHJlYWR5SW5pdGlhbGl6ZWQAAAAAAAMAAAAAAAAADFVuYXV0aG9yaXplZAAAAAQAAAAAAAAADkNvbnRyYWN0UGF1c2VkAAAAAAAFAAAAAAAAABFDb250cmFjdE5vdFBhdXNlZAAAAAAAAAYAAAAAAAAAD0JhbGFuY2VPdmVyZmxvdwAAAAAHAAAAAAAAABNJbnN1ZmZpY2llbnRCYWxhbmNlAAAAAAgAAAAAAAAAFUluc3VmZmljaWVudEFsbG93YW5jZQAAAAAAAAkAAAAAAAAAIEJvcnJvd1JhdGVVdGlsaXphdGlvbk11bE92ZXJmbG93AAAACgAAAAAAAAAZQm9ycm93UmF0ZUJhc2VBZGRPdmVyZmxvdwAAAAAAAAsAAAAAAAAAH0JvcnJvd1JhdGVCYXNlU2xvcGUxQWRkT3ZlcmZsb3cAAAAADAAAAAAAAAAbQm9ycm93UmF0ZUV4Y2Vzc011bE92ZXJmbG93AAAAAA0AAAAAAAAAIkJvcnJvd1JhdGVSYXRlQXRPcHRpbWFsQWRkT3ZlcmZsb3cAAAAAAA4AAAAAAAAAH1N1cHBseVJhdGVCb3Jyb3dSYXRlTXVsT3ZlcmZsb3cAAAAADwAAAAAAAAATTmV3SW5kZXhNdWxPdmVyZmxvdwAAAAAQAAAAAAAAABRQb3dQcmVjaXNpb25PdmVyZmxvdwAAABEAAAAAAAAAGFJlY292ZXJ5QWxyZWFkeVNjaGVkdWxlZAAAABIAAAAAAAAAE05vUmVjb3ZlcnlTY2hlZHVsZWQAAAAAEwAAAAAAAAASVGltZWxvY2tOb3RFeHBpcmVkAAAAAAAUAAAAAAAAABBUaW1lbG9ja092ZXJmbG93AAAAFQAAADlPcmFjbGUgcHJpY2UgYWdlIGV4Y2VlZHMgdGhlIGNvbmZpZ3VyZWQgbWF4X2FnZSB0aHJlc2hvbGQAAAAAAAAKU3RhbGVQcmljZQAAAAAAFgAAADVPcmFjbGUgcmV0dXJuZWQgbm8gcHJpY2UgZGF0YSBmb3IgdGhlIHJlcXVlc3RlZCBhc3NldAAAAAAAABFQcmljZU5vdEF2YWlsYWJsZQAAAAAAABcAAAAgT3JhY2xlIHByaWNlIGlzIHplcm8gb3IgbmVnYXRpdmUAAAAMSW52YWxpZFByaWNlAAAAGAAAADZOb3JtYWxpemVkIHByaWNlIGlzIGJlbG93IHRoZSBjb25maWd1cmVkIG1pbmltdW0gZmxvb3IAAAAAAA9QcmljZUJlbG93Rmxvb3IAAAAAGQAAAC9PcmFjbGUgY29udHJhY3QgYWRkcmVzcyBoYXMgbm90IGJlZW4gY29uZmlndXJlZAAAAAATT3JhY2xlTm90Q29uZmlndXJlZAAAAAAaAAAAL0RlY2ltYWwgbm9ybWFsaXphdGlvbiBvdmVyZmxvd2VkIG9yIHVuZGVyZmxvd2VkAAAAABRQcmljZVNjYWxpbmdPdmVyZmxvdwAAABsAAAAvT3JhY2xlIHByaWNlIHRpbWVzdGFtcCBpcyB0b28gZmFyIGluIHRoZSBmdXR1cmUAAAAAE09yYWNsZVByaWNlSW5GdXR1cmUAAAAAHAAAADlCdXllciBvZmZlcmVkIGEgcGF5bWVudCB0b2tlbiB0aGUgbGlzdGluZyBkb2VzIG5vdCBhY2NlcHQAAAAAAAAUUGF5bWVudFRva2VuTWlzbWF0Y2gAAAAdAAAALkEgYm9ycm93IHBvc2l0aW9uIGNhbm5vdCBtaXggY29sbGF0ZXJhbCBhc3NldHMAAAAAABdDb2xsYXRlcmFsQXNzZXRNaXNtYXRjaAAAAAAeAAAAPlRoZSByZXF1ZXN0ZWQgcmVzZXJ2ZSB3aXRoZHJhd2FsIGV4Y2VlZHMgd2l0aGRyYXdhYmxlIHJlc2VydmVzAAAAAAAUSW5zdWZmaWNpZW50UmVzZXJ2ZXMAAAAfAAAAAAAAABNJbnZlc3Rvck5vdEFwcHJvdmVkAAAAACAAAAA4QSBsaXF1aWRhdGlvbiB3b3VsZCByZXBheSBubyBkZWJ0IG9yIHNlaXplIG5vIGNvbGxhdGVyYWwAAAAVTGlxdWlkYXRpb25BbW91bnRaZXJvAAAAAAAAIQAAADlBIGNvbGxhdGVyYWwgdG9wLXVwIG9yIHdpdGhkcmF3YWwgYW1vdW50IG11c3QgYmUgcG9zaXRpdmUAAAAAAAANSW52YWxpZEFtb3VudAAAAAAAACIAAAAuVGhlIGNhbGxlciBoYXMgbm8gYm9ycm93IHBvc2l0aW9uIGluIHRoaXMgcG9vbAAAAAAAEFBvc2l0aW9uTm90Rm91bmQAAAAjAAAAPUEgd2l0aGRyYXdhbCBhc2tzIGZvciBtb3JlIGNvbGxhdGVyYWwgdGhhbiB0aGUgcG9zaXRpb24gaG9sZHMAAAAAAAAWSW5zdWZmaWNpZW50Q29sbGF0ZXJhbAAAAAAAJAAAADhUaGUgcG9zaXRpb24gd291bGQgZW5kIGFib3ZlIHRoZSBjb2xsYXRlcmFsIGZhY3RvciBsaW1pdAAAABhDb2xsYXRlcmFsRmFjdG9yRXhjZWVkZWQAAAAlAAAASFRoZSBwb3NpdGlvbiB3b3VsZCBlbmQgYmVsb3cgdGhlIG1pbmltdW0gaGVhbHRoIGZhY3RvciBgYm9ycm93YCBlbmZvcmNlcwAAABJIZWFsdGhGYWN0b3JUb29Mb3cAAAAAACYAAAA0VGhlIGNvbGxhdGVyYWwgYXNzZXQgaXMgbm90IG9uIHRoaXMgcG9vbCdzIGFsbG93bGlzdAAAABRDb2xsYXRlcmFsTm90QWxsb3dlZAAAACcAAAA8VGhlIHBvb2wncyBjb2xsYXRlcmFsIGFsbG93bGlzdCBoYXMgcmVhY2hlZCBpdHMgbWF4aW11bSBzaXplAAAAF0NvbGxhdGVyYWxBbGxvd2xpc3RGdWxsAAAAACgAAAApVGhlIHJlcXVlc3RlZCBsZW5kaW5nIHBvb2wgZG9lcyBub3QgZXhpc3QAAAAAAAAMUG9vbE5vdEZvdW5kAAAAKQAAADpPcmFjbGUgZGV2aWF0aW9uIGNvbmZpZ3VyYXRpb24gaXMgb3V0IG9mIHRoZSBhbGxvd2VkIHJhbmdlAAAAAAAcSW52YWxpZE9yYWNsZURldmlhdGlvbkNvbmZpZwAAACoAAABRT3JhY2xlIHByaWNlIGhpc3RvcnkgaXMgbWlzc2luZywgdG9vIHNob3J0LCBvciBkb2VzIG5vdCBjb250YWluIHRoZSBsYXRlc3QgcmVjb3JkAAAAAAAAGEluc3VmZmljaWVudFByaWNlSGlzdG9yeQAAACsAAABETGF0ZXN0IG9yYWNsZSBwcmljZSBkZXZpYXRlcyB0b28gZmFyIGZyb20gdGhlIHJlY2VudCBwcmljZSByZWZlcmVuY2UAAAAOUHJpY2VEZXZpYXRpb24AAAAAACwAAABDVGhlIHBvb2wgaXMgZGVhY3RpdmF0ZWQgYW5kIGRvZXMgbm90IGFjY2VwdCBuZXcgZGVwb3NpdHMgb3IgYm9ycm93cwAAAAAMUG9vbEluYWN0aXZlAAAALQAAADhOb3JtYWxpemVkIHByaWNlIGlzIGFib3ZlIHRoZSBjb25maWd1cmVkIG1heGltdW0gY2VpbGluZwAAABFQcmljZUFib3ZlQ2VpbGluZwAAAAAAAC4AAAAxT3JhY2xlIGd1YXJkcmFpbCBjb25maWd1cmF0aW9uIHZhbHVlcyBhcmUgaW52YWxpZAAAAAAAABNJbnZhbGlkT3JhY2xlQ29uZmlnAAAAAC8AAAApUHJvcGVydHkgaGFzIG5vIG9uLWNoYWluIGxpc3RpbmcgbWV0YWRhdGEAAAAAAAARUHJvcGVydHlOb3RMaXN0ZWQAAAAAAAAxAAAAIFByb3BlcnR5IGxpc3RpbmcgaXMgbm90IHZlcmlmaWVkAAAAE1Byb3BlcnR5Tm90VmVyaWZpZWQAAAAAMgAAACdQcm9wZXJ0eSBsaXN0aW5nIGlzIGluYWN0aXZlIChkZWxpc3RlZCkAAAAAEVByb3BlcnR5Tm90QWN0aXZlAAAAAAAAMwAAADxSZXF1ZXN0ZWQgc2hhcmVzIGV4Y2VlZCB0aGUgcmVtYWluaW5nIGxpc3RlZCBzaGFyZSBpbnZlbnRvcnkAAAAbSW5zdWZmaWNpZW50U2hhcmVzQXZhaWxhYmxlAAAAADQ=",
        "AAAABAAAAAAAAAAAAAAADUNvbnRyYWN0RXJyb3IAAAAAAAAzAAAAAAAAAAhOb3RBZG1pbgAAAAEAAAAAAAAAD05vdFBlbmRpbmdBZG1pbgAAAAACAAAAAAAAABJBbHJlYWR5SW5pdGlhbGl6ZWQAAAAAAAMAAAAAAAAADFVuYXV0aG9yaXplZAAAAAQAAAAAAAAADkNvbnRyYWN0UGF1c2VkAAAAAAAFAAAAAAAAABFDb250cmFjdE5vdFBhdXNlZAAAAAAAAAYAAAAAAAAAD0JhbGFuY2VPdmVyZmxvdwAAAAAHAAAAAAAAABNJbnN1ZmZpY2llbnRCYWxhbmNlAAAAAAgAAAAAAAAAFUluc3VmZmljaWVudEFsbG93YW5jZQAAAAAAAAkAAAAAAAAAIEJvcnJvd1JhdGVVdGlsaXphdGlvbk11bE92ZXJmbG93AAAACgAAAAAAAAAZQm9ycm93UmF0ZUJhc2VBZGRPdmVyZmxvdwAAAAAAAAsAAAAAAAAAH0JvcnJvd1JhdGVCYXNlU2xvcGUxQWRkT3ZlcmZsb3cAAAAADAAAAAAAAAAbQm9ycm93UmF0ZUV4Y2Vzc011bE92ZXJmbG93AAAAAA0AAAAAAAAAIkJvcnJvd1JhdGVSYXRlQXRPcHRpbWFsQWRkT3ZlcmZsb3cAAAAAAA4AAAAAAAAAH1N1cHBseVJhdGVCb3Jyb3dSYXRlTXVsT3ZlcmZsb3cAAAAADwAAAAAAAAATTmV3SW5kZXhNdWxPdmVyZmxvdwAAAAAQAAAAAAAAABRQb3dQcmVjaXNpb25PdmVyZmxvdwAAABEAAAAAAAAAGFJlY292ZXJ5QWxyZWFkeVNjaGVkdWxlZAAAABIAAAAAAAAAE05vUmVjb3ZlcnlTY2hlZHVsZWQAAAAAEwAAAAAAAAASVGltZWxvY2tOb3RFeHBpcmVkAAAAAAAUAAAAAAAAABBUaW1lbG9ja092ZXJmbG93AAAAFQAAADlPcmFjbGUgcHJpY2UgYWdlIGV4Y2VlZHMgdGhlIGNvbmZpZ3VyZWQgbWF4X2FnZSB0aHJlc2hvbGQAAAAAAAAKU3RhbGVQcmljZQAAAAAAFgAAADVPcmFjbGUgcmV0dXJuZWQgbm8gcHJpY2UgZGF0YSBmb3IgdGhlIHJlcXVlc3RlZCBhc3NldAAAAAAAABFQcmljZU5vdEF2YWlsYWJsZQAAAAAAABcAAAAgT3JhY2xlIHByaWNlIGlzIHplcm8gb3IgbmVnYXRpdmUAAAAMSW52YWxpZFByaWNlAAAAGAAAADZOb3JtYWxpemVkIHByaWNlIGlzIGJlbG93IHRoZSBjb25maWd1cmVkIG1pbmltdW0gZmxvb3IAAAAAAA9QcmljZUJlbG93Rmxvb3IAAAAAGQAAAC9PcmFjbGUgY29udHJhY3QgYWRkcmVzcyBoYXMgbm90IGJlZW4gY29uZmlndXJlZAAAAAATT3JhY2xlTm90Q29uZmlndXJlZAAAAAAaAAAAL0RlY2ltYWwgbm9ybWFsaXphdGlvbiBvdmVyZmxvd2VkIG9yIHVuZGVyZmxvd2VkAAAAABRQcmljZVNjYWxpbmdPdmVyZmxvdwAAABsAAAAvT3JhY2xlIHByaWNlIHRpbWVzdGFtcCBpcyB0b28gZmFyIGluIHRoZSBmdXR1cmUAAAAAE09yYWNsZVByaWNlSW5GdXR1cmUAAAAAHAAAADlCdXllciBvZmZlcmVkIGEgcGF5bWVudCB0b2tlbiB0aGUgbGlzdGluZyBkb2VzIG5vdCBhY2NlcHQAAAAAAAAUUGF5bWVudFRva2VuTWlzbWF0Y2gAAAAdAAAALkEgYm9ycm93IHBvc2l0aW9uIGNhbm5vdCBtaXggY29sbGF0ZXJhbCBhc3NldHMAAAAAABdDb2xsYXRlcmFsQXNzZXRNaXNtYXRjaAAAAAAeAAAAPlRoZSByZXF1ZXN0ZWQgcmVzZXJ2ZSB3aXRoZHJhd2FsIGV4Y2VlZHMgd2l0aGRyYXdhYmxlIHJlc2VydmVzAAAAAAAUSW5zdWZmaWNpZW50UmVzZXJ2ZXMAAAAfAAAAAAAAABNJbnZlc3Rvck5vdEFwcHJvdmVkAAAAACAAAAA4QSBsaXF1aWRhdGlvbiB3b3VsZCByZXBheSBubyBkZWJ0IG9yIHNlaXplIG5vIGNvbGxhdGVyYWwAAAAVTGlxdWlkYXRpb25BbW91bnRaZXJvAAAAAAAAIQAAADlBIGNvbGxhdGVyYWwgdG9wLXVwIG9yIHdpdGhkcmF3YWwgYW1vdW50IG11c3QgYmUgcG9zaXRpdmUAAAAAAAANSW52YWxpZEFtb3VudAAAAAAAACIAAAAuVGhlIGNhbGxlciBoYXMgbm8gYm9ycm93IHBvc2l0aW9uIGluIHRoaXMgcG9vbAAAAAAAEFBvc2l0aW9uTm90Rm91bmQAAAAjAAAAPUEgd2l0aGRyYXdhbCBhc2tzIGZvciBtb3JlIGNvbGxhdGVyYWwgdGhhbiB0aGUgcG9zaXRpb24gaG9sZHMAAAAAAAAWSW5zdWZmaWNpZW50Q29sbGF0ZXJhbAAAAAAAJAAAADhUaGUgcG9zaXRpb24gd291bGQgZW5kIGFib3ZlIHRoZSBjb2xsYXRlcmFsIGZhY3RvciBsaW1pdAAAABhDb2xsYXRlcmFsRmFjdG9yRXhjZWVkZWQAAAAlAAAASFRoZSBwb3NpdGlvbiB3b3VsZCBlbmQgYmVsb3cgdGhlIG1pbmltdW0gaGVhbHRoIGZhY3RvciBgYm9ycm93YCBlbmZvcmNlcwAAABJIZWFsdGhGYWN0b3JUb29Mb3cAAAAAACYAAAA0VGhlIGNvbGxhdGVyYWwgYXNzZXQgaXMgbm90IG9uIHRoaXMgcG9vbCdzIGFsbG93bGlzdAAAABRDb2xsYXRlcmFsTm90QWxsb3dlZAAAACcAAAA8VGhlIHBvb2wncyBjb2xsYXRlcmFsIGFsbG93bGlzdCBoYXMgcmVhY2hlZCBpdHMgbWF4aW11bSBzaXplAAAAF0NvbGxhdGVyYWxBbGxvd2xpc3RGdWxsAAAAACgAAAApVGhlIHJlcXVlc3RlZCBsZW5kaW5nIHBvb2wgZG9lcyBub3QgZXhpc3QAAAAAAAAMUG9vbE5vdEZvdW5kAAAAKQAAADpPcmFjbGUgZGV2aWF0aW9uIGNvbmZpZ3VyYXRpb24gaXMgb3V0IG9mIHRoZSBhbGxvd2VkIHJhbmdlAAAAAAAcSW52YWxpZE9yYWNsZURldmlhdGlvbkNvbmZpZwAAACoAAABRT3JhY2xlIHByaWNlIGhpc3RvcnkgaXMgbWlzc2luZywgdG9vIHNob3J0LCBvciBkb2VzIG5vdCBjb250YWluIHRoZSBsYXRlc3QgcmVjb3JkAAAAAAAAGEluc3VmZmljaWVudFByaWNlSGlzdG9yeQAAACsAAABETGF0ZXN0IG9yYWNsZSBwcmljZSBkZXZpYXRlcyB0b28gZmFyIGZyb20gdGhlIHJlY2VudCBwcmljZSByZWZlcmVuY2UAAAAOUHJpY2VEZXZpYXRpb24AAAAAACwAAABDVGhlIHBvb2wgaXMgZGVhY3RpdmF0ZWQgYW5kIGRvZXMgbm90IGFjY2VwdCBuZXcgZGVwb3NpdHMgb3IgYm9ycm93cwAAAAAMUG9vbEluYWN0aXZlAAAALQAAAClQcm9wZXJ0eSBoYXMgbm8gb24tY2hhaW4gbGlzdGluZyBtZXRhZGF0YQAAAAAAABFQcm9wZXJ0eU5vdExpc3RlZAAAAAAAADEAAAAgUHJvcGVydHkgbGlzdGluZyBpcyBub3QgdmVyaWZpZWQAAAATUHJvcGVydHlOb3RWZXJpZmllZAAAAAAyAAAAJ1Byb3BlcnR5IGxpc3RpbmcgaXMgaW5hY3RpdmUgKGRlbGlzdGVkKQAAAAARUHJvcGVydHlOb3RBY3RpdmUAAAAAAAAzAAAAPFJlcXVlc3RlZCBzaGFyZXMgZXhjZWVkIHRoZSByZW1haW5pbmcgbGlzdGVkIHNoYXJlIGludmVudG9yeQAAABtJbnN1ZmZpY2llbnRTaGFyZXNBdmFpbGFibGUAAAAANAAAACRQb29sIHJpc2sgcGFyYW1ldGVyIGlzIG91dCBvZiBib3VuZHMAAAARSW52YWxpZFJpc2tQYXJhbXMAAAAAAAA1AAAALkludGVyZXN0IHJhdGUgbW9kZWwgcGFyYW1ldGVyIGlzIG91dCBvZiBib3VuZHMAAAAAABRJbnZhbGlkSW50ZXJlc3RNb2RlbAAAADY=",
        "AAAAAgAAAAAAAAAAAAAABFJvbGUAAAAGAAAAAAAAAAAAAAAFQWRtaW4AAAAAAAAAAAAAAAAAAAZQYXVzZXIAAAAAAAAAAAAAAAAABk9yYWNsZQAAAAAAAAAAAAAAAAAIVmVyaWZpZXIAAAAAAAAAAAAAAApMaXF1aWRhdG9yAAAAAAAAAAAAAAAAAA5FbWVyZ2VuY3lHdWFyZAAA",
        "AAAAAgAAAAAAAAAAAAAAB1JvbGVLZXkAAAAABgAAAAAAAAAAAAAABUFkbWluAAAAAAAAAAAAAAAAAAAGUGF1c2VkAAAAAAABAAAAAAAAAAdIYXNSb2xlAAAAAAIAAAATAAAH0AAAAARSb2xlAAAAAQAAAAAAAAALUm9sZU1lbWJlcnMAAAAAAQAAB9AAAAAEUm9sZQAAAAAAAAAAAAAADFBlbmRpbmdBZG1pbgAAAAAAAAAAAAAAD1BlbmRpbmdSZWNvdmVyeQA=",
        "AAAAAQAAAAAAAAAAAAAAE1BlbmRpbmdSZWNvdmVyeURhdGEAAAAAAwAAAAAAAAASZWFybGllc3RfZXhlY3V0aW9uAAAAAAAGAAAAAAAAAAxzY2hlZHVsZWRfYXQAAAAGAAAAAAAAAAxzY2hlZHVsZWRfYnkAAAAT",
        "AAAABQAAAB1FbWl0dGVkIHdoZW4gYSBsb2FuIGlzIHJlcGFpZAAAAAAAAAAAAAAFUmVwYXkAAAAAAAABAAAABXJlcGF5AAAAAAAABQAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAAAAAAAAAAAIYm9ycm93ZXIAAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAAOcmVtYWluaW5nX2RlYnQAAAAAAAsAAAAAAAAAAAAAABNjb2xsYXRlcmFsX3JlbGVhc2VkAAAAAAsAAAAAAAAAAg==",
        "AAAABQAAACxFbWl0dGVkIHdoZW4gYXNzZXRzIGFyZSBib3Jyb3dlZCBmcm9tIGEgcG9vbAAAAAAAAAAGQm9ycm93AAAAAAABAAAABmJvcnJvdwAAAAAABgAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAAAAAAAAAAAIYm9ycm93ZXIAAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAARY29sbGF0ZXJhbF9hbW91bnQAAAAAAAALAAAAAAAAAAAAAAAQY29sbGF0ZXJhbF9hc3NldAAAABMAAAAAAAAAAAAAAA1oZWFsdGhfZmFjdG9yAAAAAAAACwAAAAAAAAAC",
        "AAAABQAAAC1FbWl0dGVkIHdoZW4gYXNzZXRzIGFyZSBkZXBvc2l0ZWQgaW50byBhIHBvb2wAAAAAAAAAAAAAB0RlcG9zaXQAAAAAAQAAAAdkZXBvc2l0AAAAAAUAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAAAAAACWRlcG9zaXRvcgAAAAAAABMAAAAAAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAAAAAA1zaGFyZXNfbWludGVkAAAAAAAACwAAAAAAAAAAAAAAEm5ld190b3RhbF9kZXBvc2l0cwAAAAAACwAAAAAAAAAC",
        "AAAABQAAAC1FbWl0dGVkIHdoZW4gYXNzZXRzIGFyZSB3aXRoZHJhd24gZnJvbSBhIHBvb2wAAAAAAAAAAAAACFdpdGhkcmF3AAAAAQAAAAh3aXRoZHJhdwAAAAUAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAAAAAACndpdGhkcmF3ZXIAAAAAABMAAAAAAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAAAAAA1zaGFyZXNfYnVybmVkAAAAAAAACwAAAAAAAAAAAAAAEm5ld190b3RhbF9kZXBvc2l0cwAAAAAACwAAAAAAAAAC",
        "AAAABQAAACVFbWl0dGVkIHdoZW4gYSBwb3NpdGlvbiBpcyBsaXF1aWRhdGVkAAAAAAAAAAAAAAtMaXF1aWRhdGlvbgAAAAABAAAAC2xpcXVpZGF0aW9uAAAAAAYAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAAAAAAAAAAACmxpcXVpZGF0b3IAAAAAABMAAAAAAAAAAAAAAAtkZWJ0X3JlcGFpZAAAAAALAAAAAAAAAAAAAAARY29sbGF0ZXJhbF9zZWl6ZWQAAAAAAAALAAAAAAAAAAAAAAAHcGVuYWx0eQAAAAALAAAAAAAAAAI=",
        "AAAABQAAACpFbWl0dGVkIHdoZW4gYSBuZXcgbGVuZGluZyBwb29sIGlzIGNyZWF0ZWQAAAAAAAAAAAALUG9vbENyZWF0ZWQAAAAAAQAAAAxwb29sX2NyZWF0ZWQAAAAEAAAAAAAAAAdwb29sX2lkAAAAABAAAAAAAAAAAAAAAAVhc3NldAAAAAAAABAAAAAAAAAAAAAAAA1hc3NldF9hZGRyZXNzAAAAAAAAEwAAAAAAAAAAAAAAEWNvbGxhdGVyYWxfZmFjdG9yAAAAAAAACwAAAAAAAAAC",
        "AAAABQAAAChFbWl0dGVkIHdoZW4gcG9vbCBwYXJhbWV0ZXJzIGFyZSB1cGRhdGVkAAAAAAAAAAtQb29sVXBkYXRlZAAAAAABAAAADHBvb2xfdXBkYXRlZAAAAAQAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAAAAAACXBhcmFtZXRlcgAAAAAAABAAAAAAAAAAAAAAAAlvbGRfdmFsdWUAAAAAAAALAAAAAAAAAAAAAAAJbmV3X3ZhbHVlAAAAAAAACwAAAAAAAAAC",
        "AAAABQAAAD9FbWl0dGVkIHdoZW4gYSBib3Jyb3dlciBhZGRzIGNvbGxhdGVyYWwgdG8gYW4gZXhpc3RpbmcgcG9zaXRpb24AAAAAAAAAAA9Db2xsYXRlcmFsQWRkZWQAAAAAAQAAABBjb2xsYXRlcmFsX2FkZGVkAAAABAAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAAAAAAAAAAAIYm9ycm93ZXIAAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAACpUaGUgcG9zaXRpb24ncyBjb2xsYXRlcmFsIGFmdGVyIHRoZSB0b3AtdXAAAAAAABFjb2xsYXRlcmFsX2Ftb3VudAAAAAAAAAsAAAAAAAAAAg==",
        "AAAABQAAACBFbWl0dGVkIHdoZW4gaW50ZXJlc3QgaXMgYWNjcnVlZAAAAAAAAAAPSW50ZXJlc3RBY2NydWVkAAAAAAEAAAAQaW50ZXJlc3RfYWNjcnVlZAAAAAUAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAAAAAAEGludGVyZXN0X2FjY3J1ZWQAAAALAAAAAAAAAAAAAAAJbmV3X2luZGV4AAAAAAAACwAAAAAAAAAAAAAADnJlc2VydmVzX2FkZGVkAAAAAAALAAAAAAAAAAAAAAAJdGltZXN0YW1wAAAAAAAABgAAAAAAAAAC",
        "AAAABQAAACRFbWl0dGVkIHdoZW4gcG9vbCBpcyBwYXVzZWQvdW5wYXVzZWQAAAAAAAAAEFBvb2xQYXVzZVRvZ2dsZWQAAAABAAAAEnBvb2xfcGF1c2VfdG9nZ2xlZAAAAAAAAwAAAAAAAAAHcG9vbF9pZAAAAAAQAAAAAAAAAAAAAAAGcGF1c2VkAAAAAAABAAAAAAAAAAAAAAAIYnlfYWRtaW4AAAATAAAAAAAAAAI=",
        "AAAABQAAADNFbWl0dGVkIHdoZW4gYSBib3Jyb3dlciB3aXRoZHJhd3MgZXhjZXNzIGNvbGxhdGVyYWwAAAAAAAAAABNDb2xsYXRlcmFsV2l0aGRyYXduAAAAAAEAAAAUY29sbGF0ZXJhbF93aXRoZHJhd24AAAAEAAAAAAAAAAdwb29sX2lkAAAAABAAAAAAAAAAAAAAAAhib3Jyb3dlcgAAABMAAAAAAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAALlRoZSBwb3NpdGlvbidzIGNvbGxhdGVyYWwgYWZ0ZXIgdGhlIHdpdGhkcmF3YWwAAAAAABFjb2xsYXRlcmFsX2Ftb3VudAAAAAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAD5FbWl0dGVkIHdoZW4gdGhlIGdsb2JhbCBvcmFjbGUgZ3VhcmRyYWlsIGNvbmZpZ3VyYXRpb24gY2hhbmdlcwAAAAAAAAAAABNPcmFjbGVDb25maWdVcGRhdGVkAAAAAAEAAAAVb3JhY2xlX2NvbmZpZ191cGRhdGVkAAAAAAAABQAAAAAAAAAGY2FsbGVyAAAAAAATAAAAAAAAAAAAAAALb2xkX21heF9hZ2UAAAAABgAAAAAAAAAAAAAAC25ld19tYXhfYWdlAAAAAAYAAAAAAAAAAAAAAA1vbGRfbWluX3ByaWNlAAAAAAAACwAAAAAAAAAAAAAADW5ld19taW5fcHJpY2UAAAAAAAALAAAAAAAAAAI=",
        "AAAABQAAADBFbWl0dGVkIHdoZW4gdGhlIG9yYWNsZSBjb250cmFjdCBhZGRyZXNzIGNoYW5nZXMAAAAAAAAAFE9yYWNsZUFkZHJlc3NVcGRhdGVkAAAAAQAAABZvcmFjbGVfYWRkcmVzc191cGRhdGVkAAAAAAADAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAAAAAAAtvbGRfYWRkcmVzcwAAAAPoAAAAEwAAAAAAAAAAAAAAC25ld19hZGRyZXNzAAAAABMAAAAAAAAAAg==",
        "AAAABQAAAD9FbWl0dGVkIHdoZW4gYSBwZXItYXNzZXQgb3JhY2xlIGNvbmZpZ3VyYXRpb24gaXMgc2V0IG9yIGNsZWFyZWQAAAAAAAAAABhPcmFjbGVBc3NldENvbmZpZ1VwZGF0ZWQAAAABAAAAG29yYWNsZV9hc3NldF9jb25maWdfdXBkYXRlZAAAAAAEAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAAAAAAAVhc3NldAAAAAAAABMAAAAAAAAAAAAAAApvbGRfY29uZmlnAAAAAAPoAAAH0AAAABFPcmFjbGVBc3NldENvbmZpZwAAAAAAAAAAAAAAAAAACm5ld19jb25maWcAAAAAA+gAAAfQAAAAEU9yYWNsZUFzc2V0Q29uZmlnAAAAAAAAAAAAAAI=",
        "AAAABQAAADJFbWl0dGVkIHdoZW4gYSBwb29sIGludGVyZXN0IHJhdGUgbW9kZWwgaXMgdXBkYXRlZAAAAAAAAAAAABhJbnRlcmVzdFJhdGVNb2RlbFVwZGF0ZWQAAAABAAAAG2ludGVyZXN0X3JhdGVfbW9kZWxfdXBkYXRlZAAAAAAJAAAAAAAAAAdwb29sX2lkAAAAABAAAAAAAAAAAAAAAA1vbGRfYmFzZV9yYXRlAAAAAAAACwAAAAAAAAAAAAAACm9sZF9zbG9wZTEAAAAAAAsAAAAAAAAAAAAAAApvbGRfc2xvcGUyAAAAAAALAAAAAAAAAAAAAAAXb2xkX29wdGltYWxfdXRpbGl6YXRpb24AAAAACwAAAAAAAAAAAAAADW5ld19iYXNlX3JhdGUAAAAAAAALAAAAAAAAAAAAAAAKbmV3X3Nsb3BlMQAAAAAACwAAAAAAAAAAAAAACm5ld19zbG9wZTIAAAAAAAsAAAAAAAAAAAAAABduZXdfb3B0aW1hbF91dGlsaXphdGlvbgAAAAALAAAAAAAAAAI=",
        "AAAABQAAAClFbWl0dGVkIHdoZW4gc2hhcmVzIGFyZSBzb2xkIGJhY2sgdG8gcG9vbAAAAAAAAAAAAAAJU2hhcmVTYWxlAAAAAAAAAQAAAApzaGFyZV9zYWxlAAAAAAAEAAAAAAAAAAtwcm9wZXJ0eV9pZAAAAAAQAAAAAAAAAAAAAAAGc2VsbGVyAAAAAAATAAAAAAAAAAAAAAAGc2hhcmVzAAAAAAALAAAAAAAAAAAAAAAIcHJvY2VlZHMAAAALAAAAAAAAAAI=",
        "AAAABQAAAB5FbWl0dGVkIHdoZW4gc2hhcmVzIGFyZSBidXJuZWQAAAAAAAAAAAAMU2hhcmVzQnVybmVkAAAAAQAAAA1zaGFyZXNfYnVybmVkAAAAAAAABAAAAAAAAAALcHJvcGVydHlfaWQAAAAAEAAAAAAAAAAAAAAABGZyb20AAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAAMdG90YWxfc2hhcmVzAAAACwAAAAAAAAAC",
        "AAAABQAAAB5FbWl0dGVkIHdoZW4gc2hhcmVzIGFyZSBtaW50ZWQAAAAAAAAAAAAMU2hhcmVzTWludGVkAAAAAQAAAA1zaGFyZXNfbWludGVkAAAAAAAABAAAAAAAAAALcHJvcGVydHlfaWQAAAAAEAAAAAAAAAAAAAAAAnRvAAAAAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAAMdG90YWxfc2hhcmVzAAAACwAAAAAAAAAC",
        "AAAABQAAACtFbWl0dGVkIHdoZW4gc2hhcmVzIGFyZSBwdXJjaGFzZWQgZnJvbSBwb29sAAAAAAAAAAANU2hhcmVQdXJjaGFzZQAAAAAAAAEAAAAOc2hhcmVfcHVyY2hhc2UAAAAAAAQAAAAAAAAAC3Byb3BlcnR5X2lkAAAAABAAAAAAAAAAAAAAAAVidXllcgAAAAAAABMAAAAAAAAAAAAAAAZzaGFyZXMAAAAAAAsAAAAAAAAAAAAAAAp0b3RhbF9jb3N0AAAAAAALAAAAAAAAAAI=",
        "AAAABQAAACNFbWl0dGVkIHdoZW4gc2hhcmVzIGFyZSB0cmFuc2ZlcnJlZAAAAAAAAAAADVNoYXJlVHJhbnNmZXIAAAAAAAABAAAADnNoYXJlX3RyYW5zZmVyAAAAAAAEAAAAAAAAAAtwcm9wZXJ0eV9pZAAAAAAQAAAAAAAAAAAAAAAEZnJvbQAAABMAAAAAAAAAAAAAAAJ0bwAAAAAAEwAAAAAAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAC",
        "AAAABQAAACJFbWl0dGVkIHdoZW4gZGl2aWRlbmRzIGFyZSBjbGFpbWVkAAAAAAAAAAAAD0RpdmlkZW5kQ2xhaW1lZAAAAAABAAAAEGRpdmlkZW5kX2NsYWltZWQAAAADAAAAAAAAAAtwcm9wZXJ0eV9pZAAAAAAQAAAAAAAAAAAAAAAHY2xhaW1lcgAAAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAI=",
        "AAAABQAAACxFbWl0dGVkIHdoZW4gYSBwcm9wZXJ0eSBpcyB2ZXJpZmllZCBieSBhZG1pbgAAAAAAAAAQUHJvcGVydHlWZXJpZmllZAAAAAEAAAARcHJvcGVydHlfdmVyaWZpZWQAAAAAAAADAAAAAAAAAAtwcm9wZXJ0eV9pZAAAAAAQAAAAAAAAAAAAAAALdmVyaWZpZWRfYnkAAAAAEwAAAAAAAAAAAAAACXRpbWVzdGFtcAAAAAAAAAYAAAAAAAAAAg==",
        "AAAABQAAAClFbWl0dGVkIHdoZW4gYSBuZXcgcHJvcGVydHkgaXMgcmVnaXN0ZXJlZAAAAAAAAAAAAAASUHJvcGVydHlSZWdpc3RlcmVkAAAAAAABAAAAE3Byb3BlcnR5X3JlZ2lzdGVyZWQAAAAABQAAAAAAAAALcHJvcGVydHlfaWQAAAAAEAAAAAAAAAAAAAAABW93bmVyAAAAAAAAEwAAAAAAAAAAAAAABG5hbWUAAAAQAAAAAAAAAAAAAAAMdG90YWxfc2hhcmVzAAAACwAAAAAAAAAAAAAAD3ByaWNlX3Blcl9zaGFyZQAAAAALAAAAAAAAAAI=",
        "AAAABQAAACZFbWl0dGVkIHdoZW4gZGl2aWRlbmRzIGFyZSBkaXN0cmlidXRlZAAAAAAAAAAAABNEaXZpZGVuZERpc3RyaWJ1dGVkAAAAAAEAAAAUZGl2aWRlbmRfZGlzdHJpYnV0ZWQAAAAEAAAAAAAAAAtwcm9wZXJ0eV9pZAAAAAAQAAAAAAAAAAAAAAAMdG90YWxfYW1vdW50AAAACwAAAAAAAAAAAAAAEHBlcl9zaGFyZV9hbW91bnQAAAALAAAAAAAAAAAAAAAJdGltZXN0YW1wAAAAAAAABgAAAAAAAAAC",
        "AAAABQAAADNFbWl0dGVkIHdoZW4gYSBwcm9wZXJ0eSBpcyBhY3RpdmF0ZWQgb3IgZGVhY3RpdmF0ZWQAAAAAAAAAABVQcm9wZXJ0eVN0YXR1c0NoYW5nZWQAAAAAAAABAAAAF3Byb3BlcnR5X3N0YXR1c19jaGFuZ2VkAAAAAAMAAAAAAAAAC3Byb3BlcnR5X2lkAAAAABAAAAAAAAAAAAAAAAZhY3RpdmUAAAAAAAEAAAAAAAAAAAAAAAJieQAAAAAAEwAAAAAAAAAC",
        "AAAABQAAADpFbWl0dGVkIHdoZW4gdGhlIGNvbnRyYWN0IGlzIHBhdXNlZCB2aWEgdGhlIGVtZXJnZW5jeSBwYXRoAAAAAAAAAAAAD0VtZXJnZW5jeVBhdXNlZAAAAAABAAAAEGVtZXJnZW5jeV9wYXVzZWQAAAACAAAAAAAAAAJieQAAAAAAEwAAAAAAAAAAAAAACXRpbWVzdGFtcAAAAAAAAAYAAAAAAAAAAg==",
        "AAAABQAAAD5FbWl0dGVkIHdoZW4gdGhlIHJlY292ZXJ5IGlzIGV4ZWN1dGVkIGFuZCB0aGUgY29udHJhY3QgcmVzdW1lcwAAAAAAAAAAABBSZWNvdmVyeUV4ZWN1dGVkAAAAAQAAABFyZWNvdmVyeV9leGVjdXRlZAAAAAAAAAIAAAAAAAAAAmJ5AAAAAAATAAAAAAAAAAAAAAAJdGltZXN0YW1wAAAAAAAABgAAAAAAAAAC",
        "AAAABQAAAD5FbWl0dGVkIHdoZW4gYSBwZW5kaW5nIHJlY292ZXJ5IGlzIGNhbmNlbGxlZCB3aXRob3V0IHVucGF1c2luZwAAAAAAAAAAABFSZWNvdmVyeUNhbmNlbGxlZAAAAAAAAAEAAAAScmVjb3ZlcnlfY2FuY2VsbGVkAAAAAAACAAAAAAAAAAJieQAAAAAAEwAAAAAAAAAAAAAACXRpbWVzdGFtcAAAAAAAAAYAAAAAAAAAAg==",
        "AAAABQAAAC9FbWl0dGVkIHdoZW4gYSB0aW1lbG9ja2VkIHJlY292ZXJ5IGlzIHNjaGVkdWxlZAAAAAAAAAAAEVJlY292ZXJ5U2NoZWR1bGVkAAAAAAAAAQAAABJyZWNvdmVyeV9zY2hlZHVsZWQAAAAAAAMAAAAAAAAAAmJ5AAAAAAATAAAAAAAAAAAAAAASZWFybGllc3RfZXhlY3V0aW9uAAAAAAAGAAAAAAAAAAAAAAAJdGltZXN0YW1wAAAAAAAABgAAAAAAAAAC",
        "AAAAAgAAAChTdG9yYWdlIGtleSB0eXBlcyBmb3IgdGhlIGxlbmRpbmcgbW9kdWxlAAAAAAAAAApMZW5kaW5nS2V5AAAAAAAcAAAAAQAAAC5MZW5kaW5nIHBvb2wgY29uZmlndXJhdGlvbgpTdG9yYWdlOiBQZXJzaXN0ZW50AAAAAAAEUG9vbAAAAAEAAAAQAAAAAAAAAChMaXN0IG9mIGFsbCBwb29sIElEcwpTdG9yYWdlOiBQZXJzaXN0ZW50AAAACFBvb2xMaXN0AAAAAAAAACdUb3RhbCBudW1iZXIgb2YgcG9vbHMKU3RvcmFnZTogSW5zdGFuY2UAAAAACVBvb2xDb3VudAAAAAAAAAEAAAA1RGVwb3NpdCBwb3NpdGlvbiBmb3IgdXNlciBpbiBwb29sClN0b3JhZ2U6IFBlcnNpc3RlbnQAAAAAAAAPRGVwb3NpdFBvc2l0aW9uAAAAAAIAAAATAAAAEAAAAAEAAAA0Qm9ycm93IHBvc2l0aW9uIGZvciB1c2VyIGluIHBvb2wKU3RvcmFnZTogUGVyc2lzdGVudAAAAA5Cb3Jyb3dQb3NpdGlvbgAAAAAAAgAAABMAAAAQAAAAAQAAADFVc2VyJ3MgZGVwb3NpdCBwb3NpdGlvbnMgbGlzdApTdG9yYWdlOiBQZXJzaXN0ZW50AAAAAAAADFVzZXJEZXBvc2l0cwAAAAEAAAATAAAAAQAAADBVc2VyJ3MgYm9ycm93IHBvc2l0aW9ucyBsaXN0ClN0b3JhZ2U6IFBlcnNpc3RlbnQAAAALVXNlckJvcnJvd3MAAAAAAQAAABMAAAABAAAAKVBvb2wncyB0b3RhbCBkZXBvc2l0cwpTdG9yYWdlOiBQZXJzaXN0ZW50AAAAAAAAEVBvb2xUb3RhbERlcG9zaXRzAAAAAAAAAQAAABAAAAABAAAAKFBvb2wncyB0b3RhbCBib3Jyb3dzClN0b3JhZ2U6IFBlcnNpc3RlbnQAAAAQUG9vbFRvdGFsQm9ycm93cwAAAAEAAAAQAAAAAQAAADVQb29sJ3MgYWNjdW11bGF0ZWQgaW50ZXJlc3QgaW5kZXgKU3RvcmFnZTogUGVyc2lzdGVudAAAAAAAABFQb29sSW50ZXJlc3RJbmRleAAAAAAAAAEAAAAQAAAAAQAAACpMYXN0IGFjY3J1YWwgdGltZXN0YW1wClN0b3JhZ2U6IFBlcnNpc3RlbnQAAAAAAA9Qb29sTGFzdEFjY3J1YWwAAAAAAQAAABAAAAABAAAALFJlc2VydmUgYmFsYW5jZSBmb3IgcG9vbApTdG9yYWdlOiBQZXJzaXN0ZW50AAAADFBvb2xSZXNlcnZlcwAAAAEAAAAQAAAAAQAAADBJbnRlcmVzdCByYXRlIG1vZGVsIHBhcmFtZXRlcnMKU3RvcmFnZTogSW5zdGFuY2UAAAARSW50ZXJlc3RSYXRlTW9kZWwAAAAAAAABAAAAEAAAAAAAAAAuR2xvYmFsIGxlbmRpbmcgY29uZmlndXJhdGlvbgpTdG9yYWdlOiBJbnN0YW5jZQAAAAAADUxlbmRpbmdDb25maWcAAAAAAAABAAAAI1Bvb2wgcGF1c2Ugc3RhdHVzClN0b3JhZ2U6IEluc3RhbmNlAAAAAApQb29sUGF1c2VkAAAAAAABAAAAEAAAAAAAAAAwQ29udHJhY3QgYWRtaW5pc3RyYXRvciBhZGRyZXNzClN0b3JhZ2U6IEluc3RhbmNlAAAABUFkbWluAAAAAAAAAAAAACBPcmFjbGUgQWRkcmVzcwpTdG9yYWdlOiBJbnN0YW5jZQAAAA1PcmFjbGVBZGRyZXNzAAAAAAAAAAAAAE1NYXhpbXVtIGFnZSAoaW4gc2Vjb25kcykgYmVmb3JlIGEgcHJpY2UgaXMgY29uc2lkZXJlZCBzdGFsZQpTdG9yYWdlOiBJbnN0YW5jZQAAAAAAAAxPcmFjbGVNYXhBZ2UAAAAAAAAAPU1pbmltdW0gYWNjZXB0YWJsZSBub3JtYWxpemVkIHByaWNlIChmbG9vcikKU3RvcmFnZTogSW5zdGFuY2UAAAAAAAAOT3JhY2xlTWluUHJpY2UAAAAAAAAAAABkTWF4aW11bSBhbGxvd2VkIGRldmlhdGlvbiBmcm9tIHRoZSByZWZlcmVuY2UgcHJpY2UsIGluIGJhc2lzIHBvaW50cyAoMCA9IGRpc2FibGVkKQpTdG9yYWdlOiBJbnN0YW5jZQAAABVPcmFjbGVNYXhEZXZpYXRpb25CcHMAAAAAAAAAAAAAU051bWJlciBvZiBlYXJsaWVyIGZyZXNoIHJlY29yZHMgdXNlZCB0byBidWlsZCB0aGUgcmVmZXJlbmNlIHByaWNlClN0b3JhZ2U6IEluc3RhbmNlAAAAABZPcmFjbGVEZXZpYXRpb25SZWNvcmRzAAAAAAABAAAAo0xhc3QgdmFsaWRhdGVkIG9yYWNsZSBwcmljZSBzbmFwc2hvdCAocHJpY2UgKyB0aW1lc3RhbXApIGZvciBhbiBhc3NldApSZXRpcmVkOiBubyBsb25nZXIgd3JpdHRlbi4gS2VwdCBzbyBleGlzdGluZyBrZXkgZW5jb2RpbmdzIGRvIG5vdCBjaGFuZ2UuClN0b3JhZ2U6IFBlcnNpc3RlbnQAAAAAD0xhc3RPcmFjbGVQcmljZQAAAAABAAAAEwAAAAEAAAA9UG9vbCdzIGFjY3VtdWxhdGVkIGRlcG9zaXRvciBzdXBwbHkgaW5kZXgKU3RvcmFnZTogUGVyc2lzdGVudAAAAAAAAA9Qb29sU3VwcGx5SW5kZXgAAAAAAQAAABAAAAABAAAANERlY2ltYWxzIG9mIGEgcG9vbCdzIGFzc2V0IHRva2VuClN0b3JhZ2U6IFBlcnNpc3RlbnQAAAARUG9vbEFzc2V0RGVjaW1hbHMAAAAAAAABAAAAEAAAAAEAAAA5Q2FjaGVkIGRlY2ltYWxzIG9mIGEgY29sbGF0ZXJhbCB0b2tlbgpTdG9yYWdlOiBQZXJzaXN0ZW50AAAAAAAADUFzc2V0RGVjaW1hbHMAAAAAAAABAAAAEwAAAAEAAABPRGVidCBiZWxvdyB3aGljaCBhIGxpcXVpZGF0aW9uIG1heSBjbG9zZSB0aGUgd2hvbGUgcG9zaXRpb24KU3RvcmFnZTogUGVyc2lzdGVudAAAAAATUG9vbE1pblBvc2l0aW9uRGVidAAAAAABAAAAEAAAAAEAAABHUGVyLXBvb2wgbGlzdCBvZiBhbGxvd2VkIGNvbGxhdGVyYWwgYXNzZXQgYWRkcmVzc2VzClN0b3JhZ2U6IFBlcnNpc3RlbnQAAAAAF1Bvb2xDb2xsYXRlcmFsQWxsb3dsaXN0AAAAAAEAAAAQAAAAAQAAADxQZXItYXNzZXQgb3JhY2xlIGd1YXJkcmFpbCBjb25maWd1cmF0aW9uClN0b3JhZ2U6IFBlcnNpc3RlbnQAAAART3JhY2xlQXNzZXRDb25maWcAAAAAAAABAAAAEw==",
        "AAAAAQAAAK1QZXItYXNzZXQgb3JhY2xlIGd1YXJkcmFpbCBjb25maWd1cmF0aW9uLgoKV2hlbiBzZXQgdW5kZXIgW2BMZW5kaW5nS2V5OjpPcmFjbGVBc3NldENvbmZpZ2BdLCB0aGVzZSB2YWx1ZXMgb3ZlcnJpZGUgdGhlCmdsb2JhbCBvcmFjbGUgbWF4IGFnZSBhbmQgcHJpY2UgYm91bmRzIGZvciB0aGF0IGFzc2V0LgAAAAAAAAAAAAART3JhY2xlQXNzZXRDb25maWcAAAAAAAADAAAASU1heGltdW0gYWNjZXB0YWJsZSBwcmljZSBhZ2UgaW4gc2Vjb25kcy4gYDBgIG1lYW5zIHVzZSB0aGUgZ2xvYmFsIG1heCBhZ2UAAAAAAAAHbWF4X2FnZQAAAAAGAAAAR01heGltdW0gYWNjZXB0YWJsZSBub3JtYWxpemVkIHByaWNlIChjZWlsaW5nKS4gYDBgIGRpc2FibGVzIHRoZSBjZWlsaW5nAAAAAAltYXhfcHJpY2UAAAAAAAALAAAAQ01pbmltdW0gYWNjZXB0YWJsZSBub3JtYWxpemVkIHByaWNlIChmbG9vcikuIGAwYCBkaXNhYmxlcyB0aGUgZmxvb3IAAAAACW1pbl9wcmljZQAAAAAAAAs=",
        "AAAAAQAAANZSZXRpcmVkIG9yYWNsZSBwcmljZSBzbmFwc2hvdDogbm9ybWFsaXplZCBwcmljZSArIGZlZWQgdGltZXN0YW1wLgoKVGhlIGNvbnRyYWN0IG5vIGxvbmdlciB3cml0ZXMgW2BMZW5kaW5nS2V5OjpMYXN0T3JhY2xlUHJpY2VgXSBlbnRyaWVzLgpUaGUgdHlwZSBhbmQga2V5IHZhcmlhbnQgcmVtYWluIHNvIGV4aXN0aW5nIHN0b3JhZ2UgZW5jb2RpbmdzIGRvIG5vdCBjaGFuZ2UuAAAAAAAAAAAAE09yYWNsZVByaWNlU25hcHNob3QAAAAAAgAAAChQcmljZSBub3JtYWxpemVkIHRvIDE4LWRlY2ltYWwgcHJlY2lzaW9uAAAABXByaWNlAAAAAAAACwAAACxUaW1lc3RhbXAgcmVwb3J0ZWQgYnkgdGhlIFNFUC00MCBvcmFjbGUgZmVlZAAAAAl0aW1lc3RhbXAAAAAAAAAG",
        "AAAAAQAAACRMZW5kaW5nIHBvb2wgY29uZmlndXJhdGlvbiBhbmQgc3RhdGUAAAAAAAAAC0xlbmRpbmdQb29sAAAAAAsAAAAbQXNzZXQgc3ltYm9sIChlLmcuLCAiVVNEQyIpAAAAAAVhc3NldAAAAAAAABAAAAAWQXNzZXQgY29udHJhY3QgYWRkcmVzcwAAAAAADWFzc2V0X2FkZHJlc3MAAAAAAAATAAAAUUNsb3NlIGZhY3RvciAtIG1heCAlIG9mIGRlYnQgbGlxdWlkYXRhYmxlIHBlciB0eCAoZS5nLiwgNTAlID0gNTAwMDAwMDAwMDAwMDAwMDAwKQAAAAAAAAxjbG9zZV9mYWN0b3IAAAALAAAAMkNvbGxhdGVyYWwgZmFjdG9yIChlLmcuLCA3NSUgPSA3NTAwMDAwMDAwMDAwMDAwMDApAAAAAAARY29sbGF0ZXJhbF9mYWN0b3IAAAAAAAALAAAAF1Bvb2wgY3JlYXRpb24gdGltZXN0YW1wAAAAAApjcmVhdGVkX2F0AAAAAAAGAAAAFlVuaXF1ZSBwb29sIGlkZW50aWZpZXIAAAAAAAJpZAAAAAAAEAAAABZXaGV0aGVyIHBvb2wgaXMgYWN0aXZlAAAAAAAJaXNfYWN0aXZlAAAAAAAAAQAAADJMaXF1aWRhdGlvbiBwZW5hbHR5IChlLmcuLCA1JSA9IDUwMDAwMDAwMDAwMDAwMDAwKQAAAAAAE2xpcXVpZGF0aW9uX3BlbmFsdHkAAAAACwAAADZMaXF1aWRhdGlvbiB0aHJlc2hvbGQgKGUuZy4sIDgwJSA9IDgwMDAwMDAwMDAwMDAwMDAwMCkAAAAAABVsaXF1aWRhdGlvbl90aHJlc2hvbGQAAAAAAAALAAAAEVBvb2wgZGlzcGxheSBuYW1lAAAAAAAABG5hbWUAAAAQAAAAMVJlc2VydmUgZmFjdG9yIGluIGJhc2lzIHBvaW50cyAoZS5nLiwgMTAwMCA9IDEwJSkAAAAAAAAOcmVzZXJ2ZV9mYWN0b3IAAAAAAAQ=",
        "AAAAAQAAABdMZW5kaW5nIHBvb2wgZXZlbnQgZGF0YQAAAAAAAAAADERlcG9zaXRFdmVudAAAAAMAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAJZGVwb3NpdG9yAAAAAAAAEwAAAAAAAAAHcG9vbF9pZAAAAAAQ",
        "AAAAAQAAABNXaXRoZHJhdyBldmVudCBkYXRhAAAAAAAAAAANV2l0aGRyYXdFdmVudAAAAAAAAAMAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAJZGVwb3NpdG9yAAAAAAAAEwAAAAAAAAAHcG9vbF9pZAAAAAAQ",
        "AAAAAQAAABdQb29sIGNyZWF0ZWQgZXZlbnQgZGF0YQAAAAAAAAAAEFBvb2xDcmVhdGVkRXZlbnQAAAACAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEA==",
        "AAAAAQAAAENFbWl0dGVkIHdoZW4gYSBsaXF1aWRhdGlvbiB3cml0ZXMgb2ZmIGRlYnQgdGhhdCBubyBjb2xsYXRlcmFsIGJhY2tzAAAAAAAAAAAWQmFkRGVidFdyaXR0ZW5PZmZFdmVudAAAAAAABQAAACFUb3RhbCBkZWJ0IHJlbW92ZWQgZnJvbSB0aGUgYm9va3MAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAhib3Jyb3dlcgAAABMAAAAlUG9ydGlvbiBhYnNvcmJlZCBieSB0aGUgcG9vbCByZXNlcnZlcwAAAAAAABNjb3ZlcmVkX2J5X3Jlc2VydmVzAAAAAAsAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAADVQb3J0aW9uIHNoYXJlZCBieSBkZXBvc2l0b3JzIHRocm91Z2ggdGhlIHN1cHBseSBpbmRleAAAAAAAAApzb2NpYWxpemVkAAAAAAAL",
        "AAAAAQAAAB1SZXNlcnZlIHdpdGhkcmF3YWwgZXZlbnQgZGF0YQAAAAAAAAAAAAAWUmVzZXJ2ZXNXaXRoZHJhd25FdmVudAAAAAAABAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAZjYWxsZXIAAAAAABMAAAAAAAAAB3Bvb2xfaWQAAAAAEAAAAAAAAAAJcmVjaXBpZW50AAAAAAAAEw==",
        "AAAAAQAAAE5FbWl0dGVkIHdoZW4gYSBjb2xsYXRlcmFsIGFzc2V0IGlzIGFkZGVkIHRvIG9yIHJlbW92ZWQgZnJvbSBhIHBvb2wncyBhbGxvd2xpc3QAAAAAAAAAAAAcUG9vbENvbGxhdGVyYWxBbGxvd2xpc3RFdmVudAAAAAMAAAAxVHJ1ZSB3aGVuIHRoZSBhc3NldCB3YXMgYWRkZWQsIGZhbHNlIHdoZW4gcmVtb3ZlZAAAAAAAAAdhbGxvd2VkAAAAAAEAAAAAAAAABWFzc2V0AAAAAAAAEwAAAAAAAAAHcG9vbF9pZAAAAAAQ",
        "AAAAAQAAAFVJbnRlcmVzdCByYXRlIG1vZGVsIHBhcmFtZXRlcnMKVXNlcyBsaW5lYXIgbW9kZWw6IHJhdGUgPSBiYXNlICsgKHV0aWxpemF0aW9uICogc2xvcGUpAAAAAAAAAAAAABFJbnRlcmVzdFJhdGVNb2RlbAAAAAAAAAQAAAA7QmFzZSByYXRlIChpbiBQUkVDSVNJT04gdW5pdHMsIGUuZy4sIDIlID0gMC4wMiAqIFBSRUNJU0lPTikAAAAACWJhc2VfcmF0ZQAAAAAAAAsAAAA2T3B0aW1hbCB1dGlsaXphdGlvbiByYXRlIChlLmcuLCA4MCUgPSAwLjggKiBQUkVDSVNJT04pAAAAAAATb3B0aW1hbF91dGlsaXphdGlvbgAAAAALAAAAH1Nsb3BlIGJlbG93IG9wdGltYWwgdXRpbGl6YXRpb24AAAAABnNsb3BlMQAAAAAACwAAAB9TbG9wZSBhYm92ZSBvcHRpbWFsIHV0aWxpemF0aW9uAAAAAAZzbG9wZTIAAAAAAAs=",
        "AAAAAQAAACRCb3Jyb3cgcG9zaXRpb24gZm9yIGEgdXNlciBpbiBhIHBvb2wAAAAAAAAADkJvcnJvd1Bvc2l0aW9uAAAAAAAHAAAAE1RpbWVzdGFtcCBvZiBib3Jyb3cAAAAAC2JvcnJvd2VkX2F0AAAAAAYAAAAQQm9ycm93ZXIgYWRkcmVzcwAAAAhib3Jyb3dlcgAAABMAAAARQ29sbGF0ZXJhbCBhbW91bnQAAAAAAAARY29sbGF0ZXJhbF9hbW91bnQAAAAAAAALAAAAGENvbGxhdGVyYWwgYXNzZXQgYWRkcmVzcwAAABBjb2xsYXRlcmFsX2Fzc2V0AAAAEwAAAB1JbnRlcmVzdCBpbmRleCBhdCBib3Jyb3cgdGltZQAAAAAAAA9pbmRleF9hdF9ib3Jyb3cAAAAACwAAAAdQb29sIElEAAAAAAdwb29sX2lkAAAAABAAAAASUHJpbmNpcGFsIGJvcnJvd2VkAAAAAAAJcHJpbmNpcGFsAAAAAAAACw==",
        "AAAAAQAAACVEZXBvc2l0IHBvc2l0aW9uIGZvciBhIHVzZXIgaW4gYSBwb29sAAAAAAAAAAAAAA9EZXBvc2l0UG9zaXRpb24AAAAABgAAACNEZXBvc2l0IGFtb3VudCBpbiB1bmRlcmx5aW5nIHRva2VucwAAAAAGYW1vdW50AAAAAAALAAAAFFRpbWVzdGFtcCBvZiBkZXBvc2l0AAAADGRlcG9zaXRlZF9hdAAAAAYAAAARRGVwb3NpdG9yIGFkZHJlc3MAAAAAAAAJZGVwb3NpdG9yAAAAAAAAEwAAADJTdXBwbHkgaW5kZXggYXQgdGhlIHBvc2l0aW9uJ3MgbGFzdCBiYWxhbmNlIHVwZGF0ZQAAAAAAEGluZGV4X2F0X2RlcG9zaXQAAAALAAAAB1Bvb2wgSUQAAAAAB3Bvb2xfaWQAAAAAEAAAAD5Db21wYXRpYmlsaXR5IG1pcnJvciBvZiB0aGUgZGVwb3NpdCdzIGluZGV4ZWQgcHJpbmNpcGFsIGFtb3VudAAAAAAABnNoYXJlcwAAAAAACw==",
        "AAAAAgAAAOBTdG9yYWdlIGtleXMgZm9yIHRoZSBwcm9wZXJ0eSB0b2tlbml6YXRpb24gY29udHJhY3QKClRoaXMgZW51bSBkZWZpbmVzIHVuaXF1ZSBzdG9yYWdlIGtleXMgdG8gcHJldmVudCBjb2xsaXNpb25zIGFuZCBvcmdhbml6ZQpjb250cmFjdCBkYXRhIGVmZmljaWVudGx5LiBFYWNoIGtleSB0eXBlIGNvcnJlc3BvbmRzIHRvIGEgc3BlY2lmaWMgZGF0YQpzdHJ1Y3R1cmUgc3RvcmVkIG9uLWNoYWluLgAAAAAAAAAKU3RvcmFnZUtleQAAAAAACwAAAAAAAABJVG9rZW4gY29uZmlndXJhdGlvbiAoc3ltYm9sLCBuYW1lLCBkZWNpbWFscykKU2luZ2xlIGluc3RhbmNlIHBlciBjb250cmFjdAAAAAAAAAtUb2tlbkNvbmZpZwAAAAABAAAAS1Byb3BlcnR5IG1ldGFkYXRhIGluZGV4ZWQgYnkgcHJvcGVydHkgSUQKS2V5OiBQcm9wZXJ0eU1ldGFkYXRhKHByb3BlcnR5X2lkKQAAAAAIUHJvcGVydHkAAAABAAAABgAAAAEAAABfU2hhcmUgYmFsYW5jZSBmb3IgYSBzcGVjaWZpYyBhY2NvdW50IGFuZCBwcm9wZXJ0eQpLZXk6IFNoYXJlQmFsYW5jZShwcm9wZXJ0eV9pZCwgb3duZXJfYWRkcmVzcykAAAAADFNoYXJlQmFsYW5jZQAAAAIAAAAGAAAAEwAAAAEAAABAVG90YWwgc2hhcmVzIGlzc3VlZCBmb3IgYSBwcm9wZXJ0eQpLZXk6IFRvdGFsU2hhcmVzKHByb3BlcnR5X2lkKQAAAAtUb3RhbFNoYXJlcwAAAAABAAAABgAAAAAAAABDQWRtaW4gYWRkcmVzcyB3aXRoIHNwZWNpYWwgcGVybWlzc2lvbnMKU2luZ2xlIGluc3RhbmNlIHBlciBjb250cmFjdAAAAAAFQWRtaW4AAAAAAAAAAAAATVByb3BlcnR5IGNvdW50ZXIgdG8gZ2VuZXJhdGUgdW5pcXVlIHByb3BlcnR5IElEcwpTaW5nbGUgaW5zdGFuY2UgcGVyIGNvbnRyYWN0AAAAAAAAD1Byb3BlcnR5Q291bnRlcgAAAAABAAAAZEFsbG93YW5jZSB0cmFja2luZyBmb3IgYXBwcm92ZWQgc3BlbmRlcnMKS2V5OiBBbGxvd2FuY2UocHJvcGVydHlfaWQsIG93bmVyX2FkZHJlc3MsIHNwZW5kZXJfYWRkcmVzcykAAAAJQWxsb3dhbmNlAAAAAAAAAwAAAAYAAAATAAAAEwAAAAEAAABQQXZhaWxhYmxlIHNoYXJlcyBmb3IgYSBwcm9wZXJ0eSAodG90YWwgLSBzb2xkKQpLZXk6IEF2YWlsYWJsZVNoYXJlcyhwcm9wZXJ0eV9pZCkAAAAPQXZhaWxhYmxlU2hhcmVzAAAAAAEAAAAGAAAAAQAAAD5QcmljZSBwZXIgc2hhcmUgZm9yIGEgcHJvcGVydHkKS2V5OiBQcmljZVBlclNoYXJlKHByb3BlcnR5X2lkKQAAAAAADVByaWNlUGVyU2hhcmUAAAAAAAABAAAABgAAAAEAAABBVmVyaWZpZWQgc3RhdHVzIGZvciBhIHByb3BlcnR5CktleTogUHJvcGVydHlWZXJpZmllZChwcm9wZXJ0eV9pZCkAAAAAAAAQUHJvcGVydHlWZXJpZmllZAAAAAEAAAAGAAAAAQAAAExQYXltZW50IHRva2VuIGFjY2VwdGVkIGZvciBhIHByb3BlcnR5IGxpc3RpbmcKS2V5OiBQYXltZW50VG9rZW4ocHJvcGVydHlfaWQpAAAADFBheW1lbnRUb2tlbgAAAAEAAAAG",
        "AAAAAQAAAO1Ub2tlbiBjb25maWd1cmF0aW9uIGZvciB0aGUgcHJvcGVydHkgdG9rZW5pemF0aW9uIGNvbnRyYWN0CgpUaGlzIHN0cnVjdHVyZSBzdG9yZXMgZ2xvYmFsIGNvbmZpZ3VyYXRpb24gZm9yIHRoZSB0b2tlbiwgaW5jbHVkaW5nCm1ldGFkYXRhIGxpa2Ugc3ltYm9sLCBuYW1lLCBhbmQgYWRtaW4gc2V0dGluZ3MuIFN0b3JhZ2UgaXMgb3B0aW1pemVkCmJ5IHVzaW5nIGEgc2luZ2xlIGluc3RhbmNlIHBlciBjb250cmFjdC4AAAAAAAAAAAAAC1Rva2VuQ29uZmlnAAAAAAUAAAAmQWRtaW4gYWRkcmVzcyB3aXRoIHNwZWNpYWwgcGVybWlzc2lvbnMAAAAAAAVhZG1pbgAAAAAAABMAAAAyTnVtYmVyIG9mIGRlY2ltYWwgcGxhY2VzICh0eXBpY2FsbHkgNyBmb3IgU29yb2JhbikAAAAAAAhkZWNpbWFscwAAAAQAAAAjV2hldGhlciB0aGUgY29udHJhY3QgaXMgaW5pdGlhbGl6ZWQAAAAAC2luaXRpYWxpemVkAAAAAAEAAAAjVG9rZW4gbmFtZSAoZS5nLiwgIlByb3BlcnR5IFRva2VuIikAAAAABG5hbWUAAAAQAAAAG1Rva2VuIHN5bWJvbCAoZS5nLiwgIlBSUFQiKQAAAAAGc3ltYm9sAAAAAAAQ",
        "AAAAAQAAAMJQcm9wZXJ0eSBtZXRhZGF0YSBzdG9yZWQgb24tY2hhaW4KClRoaXMgc3RydWN0dXJlIGNvbnRhaW5zIGFsbCBlc3NlbnRpYWwgaW5mb3JtYXRpb24gYWJvdXQgYSB0b2tlbml6ZWQgcHJvcGVydHkuCkZpZWxkcyBhcmUgb3B0aW1pemVkIGZvciBzdG9yYWdlIGNvc3Qgd2hpbGUgbWFpbnRhaW5pbmcgbmVjZXNzYXJ5IGRhdGEgaW50ZWdyaXR5LgAAAAAAAAAAABBQcm9wZXJ0eU1ldGFkYXRhAAAACQAAACpUaW1lc3RhbXAgd2hlbiB0aGUgcHJvcGVydHkgd2FzIHJlZ2lzdGVyZWQAAAAAAApjcmVhdGVkX2F0AAAAAAAGAAAAJERldGFpbGVkIGRlc2NyaXB0aW9uIG9mIHRoZSBwcm9wZXJ0eQAAAAtkZXNjcmlwdGlvbgAAAAAQAAAAKldoZXRoZXIgdGhlIHByb3BlcnR5IGlzIGFjdGl2ZSBmb3IgdHJhZGluZwAAAAAACWlzX2FjdGl2ZQAAAAAAAAEAAAAcUGh5c2ljYWwgbG9jYXRpb24gb3IgYWRkcmVzcwAAAAhsb2NhdGlvbgAAABAAAAAWUHJvcGVydHkgbmFtZSBvciB0aXRsZQAAAAAABG5hbWUAAAAQAAAAJUFkZHJlc3Mgb2YgdGhlIHByb3BlcnR5IG93bmVyL2NyZWF0b3IAAAAAAAAFb3duZXIAAAAAAAATAAAAIlVuaXF1ZSBpZGVudGlmaWVyIGZvciB0aGUgcHJvcGVydHkAAAAAAAtwcm9wZXJ0eV9pZAAAAAAGAAAAMlRvdGFsIG51bWJlciBvZiBzaGFyZXMgYXZhaWxhYmxlIGZvciB0aGlzIHByb3BlcnR5AAAAAAAMdG90YWxfc2hhcmVzAAAABgAAACZUb3RhbCB2YWx1YXRpb24gaW4gYmFzZSBjdXJyZW5jeSB1bml0cwAAAAAACXZhbHVhdGlvbgAAAAAAAAs=",
      ]),
      options,
    );
  }
  public readonly fromJSON = {
    repay: this.txFromJSON<Result<BorrowPosition>>,
    borrow: this.txFromJSON<Result<BorrowPosition>>,
    approve: this.txFromJSON<null>,
    deposit: this.txFromJSON<Result<void>>,
    get_pool: this.txFromJSON<LendingPool>,
    withdraw: this.txFromJSON<Result<void>>,
    liquidate: this.txFromJSON<Result<BorrowPosition>>,
    pause_pool: this.txFromJSON<null>,
    set_oracle: this.txFromJSON<null>,
    burn_shares: this.txFromJSON<null>,
    create_pool: this.txFromJSON<Result<void>>,
    get_balance: this.txFromJSON<u64>,
    mint_shares: this.txFromJSON<null>,
    get_reserves: this.txFromJSON<i128>,
    unpause_pool: this.txFromJSON<null>,
    get_allowance: this.txFromJSON<u64>,
    list_property: this.txFromJSON<null>,
    transfer_from: this.txFromJSON<null>,
    add_collateral: this.txFromJSON<Result<BorrowPosition>>,
    accrue_interest: this.txFromJSON<Result<void>>,
    cancel_recovery: this.txFromJSON<null>,
    emergency_pause: this.txFromJSON<null>,
    purchase_shares: this.txFromJSON<null>,
    set_pool_active: this.txFromJSON<Result<void>>,
    transfer_shares: this.txFromJSON<null>,
    execute_recovery: this.txFromJSON<null>,
    get_total_shares: this.txFromJSON<u64>,
    get_user_borrows: this.txFromJSON<Array<string>>,
    set_close_factor: this.txFromJSON<null>,
    get_health_factor: this.txFromJSON<Result<i128>>,
    get_oracle_config: this.txFromJSON<readonly [u64, i128]>,
    get_total_borrows: this.txFromJSON<i128>,
    get_user_deposits: this.txFromJSON<Array<string>>,
    schedule_recovery: this.txFromJSON<null>,
    set_oracle_config: this.txFromJSON<null>,
    withdraw_reserves: this.txFromJSON<Result<void>>,
    get_interest_index: this.txFromJSON<i128>,
    get_total_deposits: this.txFromJSON<i128>,
    get_borrow_position: this.txFromJSON<BorrowPosition>,
    set_property_active: this.txFromJSON<null>,
    withdraw_collateral: this.txFromJSON<Result<BorrowPosition>>,
    get_deposit_position: this.txFromJSON<DepositPosition>,
    grant_emergency_role: this.txFromJSON<null>,
    set_pool_risk_params: this.txFromJSON<Result<void>>,
    allow_pool_collateral: this.txFromJSON<Result<void>>,
    get_investor_registry: this.txFromJSON<Option<string>>,
    get_min_position_debt: this.txFromJSON<i128>,
    revoke_emergency_role: this.txFromJSON<null>,
    set_investor_registry: this.txFromJSON<null>,
    set_min_position_debt: this.txFromJSON<null>,
    get_available_liquidity: this.txFromJSON<i128>,
    get_oracle_asset_config: this.txFromJSON<Option<OracleAssetConfig>>,
    set_oracle_asset_config: this.txFromJSON<null>,
    get_interest_rate_model: this.txFromJSON<InterestRateModel>,
    set_interest_rate_model: this.txFromJSON<Result<void>>,
    disallow_pool_collateral: this.txFromJSON<Result<void>>,
    clear_oracle_asset_config: this.txFromJSON<null>,
    get_oracle_deviation_config: this.txFromJSON<readonly [u32, u32]>,
    set_oracle_deviation_config: this.txFromJSON<null>,
    get_pool_collateral_allowlist: this.txFromJSON<Array<string>>,
  };
}
