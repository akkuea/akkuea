import { eq, and, sql, getTableColumns, type SQL } from 'drizzle-orm';
import { db } from '../db';
import {
  lendingPools,
  depositPositions,
  borrowPositions,
  transactions,
  type LendingPool,
  type NewLendingPool,
  type DepositPosition,
  type NewDepositPosition,
  type BorrowPosition,
  type NewBorrowPosition,
  type Transaction,
} from '../db/schema';
import type { DbTransaction } from '../db/types';
import { ApiError } from '../errors/ApiError';
import { BaseRepository } from './BaseRepository';
import { computeRepayment } from '../utils/repayment';
import { logger } from '../services/logger';

export interface LendingPoolFilter {
  asset?: string;
  isActive?: boolean;
}

export interface PaginationOptions {
  page: number;
  limit: number;
}

export interface PaginatedResult<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface BorrowPositionWithPool extends BorrowPosition {
  poolAssetAddress: string;
  liquidationThreshold: string;
}

export interface LiquidationBadDebt {
  amount: string;
  coveredByReserves: string;
  socialized: string;
}

export interface ReconcileLiquidationInput {
  txHash: string;
  poolId: string;
  borrowerId: string;
  /** Verified on-chain `liquidate` return value (BorrowPosition). */
  returnedPosition: {
    principal: bigint;
    collateralAmount: bigint;
  };
  /** Verified on-chain `debt_repaid` from the Liquidation event (token base units). */
  debtRepaid: bigint;
  /** Verified on-chain `collateral_seized` from the Liquidation event (token base units). */
  collateralSeized: bigint;
  /** Verified on-chain `bad_debt` event, if any. */
  badDebt?: LiquidationBadDebt;
  /** Token decimals used to convert base units to database amounts. */
  decimals: number;
}

export interface ReconcileLiquidationResult {
  txHash: string;
  poolId: string;
  borrowerId: string;
  closed: boolean;
  reconciled: boolean;
  unmatched: boolean;
  debtRepaid: string;
  collateralSeized: string;
  badDebt?: LiquidationBadDebt;
  /** True when this call inserted the transaction row (i.e. not a duplicate confirmation). */
  applied: boolean;
  transaction?: Transaction;
}

export type LinkContractPoolResult =
  | { status: 'updated'; pool: LendingPool }
  | { status: 'unchanged'; pool: LendingPool }
  | { status: 'conflict'; reason: 'already_linked' | 'linked_elsewhere' };

/**
 * Convert a BigInt token base-unit amount to a fixed 7-decimal string using exact
 * integer arithmetic (no floating point).
 */
export function baseUnitsToDecimalString(amount: bigint, decimals: number): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const fraction = abs % scale;
  const fractionStr = fraction.toString().padStart(decimals, '0');
  const result = decimals > 0 ? `${whole.toString()}.${fractionStr}` : whole.toString();
  return negative ? `-${result}` : result;
}

/**
 * Parse a database decimal string into BigInt base units using exact string arithmetic.
 */
export function decimalStringToBaseUnits(value: string, decimals: number): bigint {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '-') return 0n;
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [wholePart = '0', fractionPart = ''] = unsigned.split('.');
  const paddedFraction = (fractionPart + '0'.repeat(decimals)).slice(0, decimals);
  const combined = `${wholePart || '0'}${paddedFraction}`.replace(/^0+(?=\d)/, '');
  const result = BigInt(combined === '' ? '0' : combined);
  return negative ? -result : result;
}

function toFixed7(baseUnits: bigint, decimals: number): string {
  const value = baseUnitsToDecimalString(baseUnits, decimals);
  const [whole, fraction = ''] = value.split('.');
  return `${whole}.${(fraction + '0000000').slice(0, 7)}`;
}

function clampSubtract(a: bigint, b: bigint): bigint {
  const result = a - b;
  return result < 0n ? 0n : result;
}

/**
 * Compute utilization rate as a percentage string with 2 decimals (matching
 * `decimal(5, 2)`) using exact BigInt arithmetic.
 */
function computeUtilizationRate(totalBorrows: bigint, totalDeposits: bigint): string {
  if (totalDeposits <= 0n) return '0.00';
  const scaled = (totalBorrows * 10000n) / totalDeposits;
  const clamped = scaled > 99999n ? 99999n : scaled;
  const whole = clamped / 100n;
  const fraction = (clamped % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${fraction}`;
}

export interface PartialLiquidationStateInput {
  dbPrincipal: bigint;
  dbAccruedInterest: bigint;
  dbCollateral: bigint;
  debtRepaid: bigint;
  collateralSeized: bigint;
}

export interface PartialLiquidationStateResult {
  newPrincipal: bigint;
  newAccruedInterest: bigint;
  newCollateral: bigint;
  debtRemoved: bigint;
  reconciled: boolean;
}

/**
 * Apply a partial on-chain liquidation to database position amounts using exact
 * BigInt arithmetic. `debtRepaid` is applied once (accrued interest first, then
 * principal) so remaining debt equals `max(dbTotalDebt - debtRepaid, 0)`.
 * `reconciled` is set only when on-chain `debtRepaid > dbTotalDebt` or
 * `collateralSeized > dbCollateral`.
 */
export function computePartialLiquidation(
  input: PartialLiquidationStateInput,
): PartialLiquidationStateResult {
  const { dbPrincipal, dbAccruedInterest, dbCollateral, debtRepaid, collateralSeized } = input;
  const dbTotalDebt = dbPrincipal + dbAccruedInterest;

  const interestRepaid = debtRepaid < dbAccruedInterest ? debtRepaid : dbAccruedInterest;
  const remainingAfterInterest = debtRepaid - interestRepaid;
  const principalRepaid =
    remainingAfterInterest < dbPrincipal ? remainingAfterInterest : dbPrincipal;

  const newAccruedInterest = dbAccruedInterest - interestRepaid;
  const newPrincipal = dbPrincipal - principalRepaid;
  const newCollateral = clampSubtract(dbCollateral, collateralSeized);

  const reconciled = debtRepaid > dbTotalDebt || collateralSeized > dbCollateral;
  const debtRemoved = dbTotalDebt - (newPrincipal + newAccruedInterest);

  return {
    newPrincipal,
    newAccruedInterest,
    newCollateral,
    debtRemoved,
    reconciled,
  };
}

export class LendingRepository extends BaseRepository<
  typeof lendingPools,
  LendingPool,
  NewLendingPool
> {
  constructor() {
    super(lendingPools);
  }

  async findPaginated(
    options: PaginationOptions,
    filter?: LendingPoolFilter,
  ): Promise<PaginatedResult<LendingPool>> {
    const { page, limit } = options;
    const offset = (page - 1) * limit;

    const conditions = filter ? this.buildFilterConditions(filter) : [];
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const countResult = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(lendingPools)
      .where(whereClause);
    const total = countResult[0]?.count ?? 0;

    const data = await db
      .select()
      .from(lendingPools)
      .where(whereClause)
      .limit(limit)
      .offset(offset);

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findActivePool(id: string): Promise<LendingPool | undefined> {
    const results = await db
      .select()
      .from(lendingPools)
      .where(
        and(
          eq(lendingPools.id, id),
          eq(lendingPools.isActive, true),
          eq(lendingPools.isPaused, false),
        ),
      );
    return results[0];
  }

  async deposit(
    poolId: string,
    depositorId: string,
    amount: string,
    shares: string,
  ): Promise<DepositPosition> {
    return await db.transaction(async (tx: DbTransaction) => {
      const results = await tx
        .insert(depositPositions)
        .values({
          poolId,
          depositorId,
          amount,
          shares,
        } satisfies NewDepositPosition)
        .onConflictDoUpdate({
          target: [depositPositions.poolId, depositPositions.depositorId],
          set: {
            amount: sql`${depositPositions.amount}::numeric + ${amount}::numeric`,
            shares: sql`${depositPositions.shares}::numeric + ${shares}::numeric`,
          },
        })
        .returning();

      const position = results[0]!;

      await tx
        .update(lendingPools)
        .set({
          totalDeposits: sql`${lendingPools.totalDeposits}::numeric + ${amount}::numeric`,
          availableLiquidity: sql`${lendingPools.availableLiquidity}::numeric + ${amount}::numeric`,
          utilizationRate: sql`CASE WHEN (${lendingPools.totalDeposits}::numeric + ${amount}::numeric) = 0 THEN 0 ELSE (${lendingPools.totalBorrows}::numeric / (${lendingPools.totalDeposits}::numeric + ${amount}::numeric)) * 100 END`,
        })
        .where(eq(lendingPools.id, poolId));

      return position;
    });
  }

  /**
   * Withdraws `amount` from the user's single deposit position in `poolId`.
   * Locks both the deposit position row and the pool row (`FOR UPDATE`),
   * validates position balance and pool liquidity in exact SQL `numeric`
   * arithmetic, and updates the position and pool totals by the exact same
   * amount. Withdrawing the exact balance leaves the position row at
   * `0.0000000` so concurrent full-balance withdrawals serialize on the row
   * lock and deterministically return 400 `INSUFFICIENT_BALANCE`.
   */
  async withdraw(
    poolId: string,
    depositorId: string,
    amount: string,
  ): Promise<DepositPosition | undefined> {
    return await db.transaction(async (tx: DbTransaction) => {
      const positionRows = await tx
        .select({
          position: depositPositions,
          insufficientBalance: sql<boolean>`${depositPositions.amount}::numeric < ${amount}::numeric`,
        })
        .from(depositPositions)
        .where(
          and(eq(depositPositions.poolId, poolId), eq(depositPositions.depositorId, depositorId)),
        )
        .for('update')
        .limit(1);

      const row = positionRows[0];
      if (!row) return undefined;

      if (row.insufficientBalance) {
        throw new ApiError(
          400,
          'INSUFFICIENT_BALANCE',
          'Withdrawal amount exceeds deposited balance',
        );
      }

      const poolRows = await tx
        .select({
          id: lendingPools.id,
          insufficientLiquidity: sql<boolean>`${lendingPools.availableLiquidity}::numeric < ${amount}::numeric`,
        })
        .from(lendingPools)
        .where(eq(lendingPools.id, poolId))
        .for('update')
        .limit(1);

      const poolRow = poolRows[0];
      if (!poolRow) {
        throw new ApiError(404, 'NOT_FOUND', `Active pool with id ${poolId} not found`);
      }

      if (poolRow.insufficientLiquidity) {
        throw new ApiError(400, 'INSUFFICIENT_LIQUIDITY', 'Insufficient liquidity in pool');
      }

      const [updated] = await tx
        .update(depositPositions)
        .set({
          amount: sql`${depositPositions.amount}::numeric - ${amount}::numeric`,
          shares: sql`GREATEST(${depositPositions.shares}::numeric - ${amount}::numeric, 0)`,
        })
        .where(eq(depositPositions.id, row.position.id))
        .returning();

      await tx
        .update(lendingPools)
        .set({
          totalDeposits: sql`${lendingPools.totalDeposits}::numeric - ${amount}::numeric`,
          availableLiquidity: sql`${lendingPools.availableLiquidity}::numeric - ${amount}::numeric`,
          utilizationRate: sql`CASE WHEN (${lendingPools.totalDeposits}::numeric - ${amount}::numeric) = 0 THEN 0 ELSE (${lendingPools.totalBorrows}::numeric / (${lendingPools.totalDeposits}::numeric - ${amount}::numeric)) * 100 END`,
        })
        .where(eq(lendingPools.id, poolId));

      return updated;
    });
  }

  async borrow(
    poolId: string,
    borrowerId: string,
    data: { borrowAmount: string; collateralAmount: string; collateralAsset: string },
  ): Promise<BorrowPosition> {
    return await db.transaction(async (tx: DbTransaction) => {
      const results = await tx
        .insert(borrowPositions)
        .values({
          poolId,
          borrowerId,
          principal: data.borrowAmount,
          collateralAmount: data.collateralAmount,
          collateralAsset: data.collateralAsset,
          healthFactor: '1.0000',
        } satisfies NewBorrowPosition)
        .returning();

      const position = results[0]!;

      await tx
        .update(lendingPools)
        .set({
          totalBorrows: sql`${lendingPools.totalBorrows}::numeric + ${data.borrowAmount}::numeric`,
          availableLiquidity: sql`GREATEST(${lendingPools.availableLiquidity}::numeric - ${data.borrowAmount}::numeric, 0)`,
          utilizationRate: sql`CASE WHEN ${lendingPools.totalDeposits}::numeric = 0 THEN 0 ELSE ((${lendingPools.totalBorrows}::numeric + ${data.borrowAmount}::numeric) / ${lendingPools.totalDeposits}::numeric) * 100 END`,
        })
        .where(eq(lendingPools.id, poolId));

      return position;
    });
  }

  async repay(
    poolId: string,
    borrowerId: string,
    amount: string,
  ): Promise<BorrowPosition | undefined> {
    return await db.transaction(async (tx: DbTransaction) => {
      const [existing] = await tx
        .select()
        .from(borrowPositions)
        .where(and(eq(borrowPositions.poolId, poolId), eq(borrowPositions.borrowerId, borrowerId)))
        .limit(1);

      if (!existing) return undefined;

      const {
        principalRepaid,
        remainingPrincipal,
        remainingInterest,
        remainingDebt,
        remainingCollateral,
      } = computeRepayment(
        {
          principal: parseFloat(existing.principal),
          accruedInterest: parseFloat(existing.accruedInterest),
          collateralAmount: parseFloat(existing.collateralAmount),
        },
        parseFloat(amount),
      );

      let updated: BorrowPosition;
      if (remainingDebt === 0) {
        await tx.delete(borrowPositions).where(eq(borrowPositions.id, existing.id));
        updated = {
          ...existing,
          principal: '0.0000000',
          accruedInterest: '0.0000000',
          collateralAmount: '0.0000000',
        };
      } else {
        const [updatedRecord] = await tx
          .update(borrowPositions)
          .set({
            principal: remainingPrincipal.toFixed(7),
            accruedInterest: remainingInterest.toFixed(7),
            collateralAmount: remainingCollateral.toFixed(7),
          })
          .where(eq(borrowPositions.id, existing.id))
          .returning();

        if (!updatedRecord) {
          throw new Error('Borrow position update failed during repayment');
        }

        updated = updatedRecord;
      }

      await tx
        .update(lendingPools)
        .set({
          totalBorrows: sql`GREATEST(${lendingPools.totalBorrows}::numeric - ${principalRepaid.toFixed(7)}::numeric, 0)`,
          availableLiquidity: sql`${lendingPools.availableLiquidity}::numeric + ${principalRepaid.toFixed(7)}::numeric`,
          utilizationRate: sql`CASE WHEN ${lendingPools.totalDeposits}::numeric = 0 THEN 0 ELSE (GREATEST(${lendingPools.totalBorrows}::numeric - ${principalRepaid.toFixed(7)}::numeric, 0) / ${lendingPools.totalDeposits}::numeric) * 100 END`,
        })
        .where(eq(lendingPools.id, poolId));

      return updated;
    });
  }

  /**
   * Atomically reconcile a chain-confirmed liquidation against database state.
   *
   * The `transactions` row (type `liquidation`, unique `hash`) is inserted first inside the
   * database transaction so duplicate or concurrent confirmations of the same `txHash` are
   * idempotent and never mutate pool or position state twice.
   */
  async reconcileLiquidation(
    input: ReconcileLiquidationInput,
  ): Promise<ReconcileLiquidationResult> {
    const {
      txHash,
      poolId,
      borrowerId,
      returnedPosition,
      debtRepaid,
      collateralSeized,
      badDebt,
      decimals,
    } = input;

    const closed = returnedPosition.principal === 0n && returnedPosition.collateralAmount === 0n;
    const debtRepaidStr = toFixed7(debtRepaid, decimals);
    const collateralSeizedStr = toFixed7(collateralSeized, decimals);

    return await db.transaction(async (tx: DbTransaction) => {
      // Lock the pool row first to serialize concurrent reconciliations for the same pool.
      const [pool] = await tx
        .select()
        .from(lendingPools)
        .where(eq(lendingPools.id, poolId))
        .for('update')
        .limit(1);

      if (!pool) {
        throw new Error(`Lending pool ${poolId} not found`);
      }

      // Insert the transaction row first. The unique index on `hash` guarantees that a
      // concurrent confirmation of the same txHash fails here and is handled as a duplicate.
      const insertedRows = await tx
        .insert(transactions)
        .values({
          type: 'liquidation',
          hash: txHash,
          fromUserId: borrowerId,
          amount: debtRepaidStr,
          asset: pool.assetAddress,
          status: 'confirmed',
          metadata: {
            liquidation: true,
            poolId,
            borrowerId,
            closed,
            debtRepaid: debtRepaidStr,
            collateralSeized: collateralSeizedStr,
            ...(badDebt ? { badDebt } : {}),
          },
        })
        .onConflictDoNothing({ target: transactions.hash })
        .returning();

      if (insertedRows.length === 0) {
        // Duplicate confirmation: return the stored result without mutating state again.
        const [existing] = await tx
          .select()
          .from(transactions)
          .where(eq(transactions.hash, txHash))
          .limit(1);

        const metadata = (existing?.metadata ?? {}) as Record<string, unknown>;
        const storedBadDebt = metadata.badDebt as LiquidationBadDebt | undefined;
        const unmatched = metadata.unmatched === true;

        return {
          txHash,
          poolId,
          borrowerId,
          closed: metadata.closed === true,
          reconciled: metadata.reconciled === true,
          unmatched,
          debtRepaid: (metadata.debtRepaid as string | undefined) ?? debtRepaidStr,
          collateralSeized:
            (metadata.collateralSeized as string | undefined) ?? collateralSeizedStr,
          ...(storedBadDebt ? { badDebt: storedBadDebt } : {}),
          applied: false,
          transaction: existing,
        };
      }

      const transaction = insertedRows[0]!;

      // Lock the borrow position row.
      const [position] = await tx
        .select()
        .from(borrowPositions)
        .where(and(eq(borrowPositions.poolId, poolId), eq(borrowPositions.borrowerId, borrowerId)))
        .for('update')
        .limit(1);

      if (!position) {
        // Missing database position: record the hash as unmatched, leave pool totals untouched.
        const [updatedTx] = await tx
          .update(transactions)
          .set({
            metadata: {
              liquidation: true,
              poolId,
              borrowerId,
              unmatched: true,
              closed,
              debtRepaid: debtRepaidStr,
              collateralSeized: collateralSeizedStr,
              ...(badDebt ? { badDebt } : {}),
            },
          })
          .where(eq(transactions.id, transaction.id))
          .returning();

        logger.warn('Liquidation confirmation for missing borrow position', {
          txHash,
          poolId,
          borrowerId,
        });

        return {
          txHash,
          poolId,
          borrowerId,
          closed,
          reconciled: false,
          unmatched: true,
          debtRepaid: debtRepaidStr,
          collateralSeized: collateralSeizedStr,
          ...(badDebt ? { badDebt } : {}),
          applied: true,
          transaction: updatedTx ?? transaction,
        };
      }

      const dbPrincipal = decimalStringToBaseUnits(position.principal, decimals);
      const dbAccruedInterest = decimalStringToBaseUnits(position.accruedInterest, decimals);
      const dbCollateral = decimalStringToBaseUnits(position.collateralAmount, decimals);
      const dbTotalDebt = dbPrincipal + dbAccruedInterest;

      let reconciled = false;

      if (closed) {
        // Full close (normal or bad-debt): delete the position. On-chain accrued debt normally
        // exceeds the stored database debt, so clamp the subtraction at zero without setting
        // `reconciled`. Only `debtRepaid` is credited to `availableLiquidity`.
        await tx.delete(borrowPositions).where(eq(borrowPositions.id, position.id));

        const newTotalBorrows = clampSubtract(
          decimalStringToBaseUnits(pool.totalBorrows, decimals),
          dbTotalDebt,
        );
        const newAvailableLiquidity =
          decimalStringToBaseUnits(pool.availableLiquidity, decimals) + debtRepaid;
        const totalDeposits = decimalStringToBaseUnits(pool.totalDeposits, decimals);

        await tx
          .update(lendingPools)
          .set({
            totalBorrows: toFixed7(newTotalBorrows, decimals),
            availableLiquidity: toFixed7(newAvailableLiquidity, decimals),
            utilizationRate: computeUtilizationRate(newTotalBorrows, totalDeposits),
          })
          .where(eq(lendingPools.id, poolId));
      } else {
        // Partial liquidation: apply debtRepaid once (interest first, then principal),
        // clamping at zero and flagging reconciliation only when DB values were smaller.
        const partial = computePartialLiquidation({
          dbPrincipal,
          dbAccruedInterest,
          dbCollateral,
          debtRepaid,
          collateralSeized,
        });
        reconciled = partial.reconciled;

        await tx
          .update(borrowPositions)
          .set({
            principal: toFixed7(partial.newPrincipal, decimals),
            accruedInterest: toFixed7(partial.newAccruedInterest, decimals),
            collateralAmount: toFixed7(partial.newCollateral, decimals),
          })
          .where(eq(borrowPositions.id, position.id));

        const newTotalBorrows = clampSubtract(
          decimalStringToBaseUnits(pool.totalBorrows, decimals),
          partial.debtRemoved,
        );
        const newAvailableLiquidity =
          decimalStringToBaseUnits(pool.availableLiquidity, decimals) + debtRepaid;
        const totalDeposits = decimalStringToBaseUnits(pool.totalDeposits, decimals);

        await tx
          .update(lendingPools)
          .set({
            totalBorrows: toFixed7(newTotalBorrows, decimals),
            availableLiquidity: toFixed7(newAvailableLiquidity, decimals),
            utilizationRate: computeUtilizationRate(newTotalBorrows, totalDeposits),
          })
          .where(eq(lendingPools.id, poolId));
      }

      const [updatedTx] = await tx
        .update(transactions)
        .set({
          metadata: {
            liquidation: true,
            poolId,
            borrowerId,
            closed,
            reconciled,
            debtRepaid: debtRepaidStr,
            collateralSeized: collateralSeizedStr,
            ...(badDebt ? { badDebt } : {}),
          },
        })
        .where(eq(transactions.id, transaction.id))
        .returning();

      return {
        txHash,
        poolId,
        borrowerId,
        closed,
        reconciled,
        unmatched: false,
        debtRepaid: debtRepaidStr,
        collateralSeized: collateralSeizedStr,
        ...(badDebt ? { badDebt } : {}),
        applied: true,
        transaction: updatedTx ?? transaction,
      };
    });
  }

  async findByContractPoolId(contractPoolId: string): Promise<LendingPool | undefined> {
    const results = await db
      .select()
      .from(lendingPools)
      .where(eq(lendingPools.contractPoolId, contractPoolId))
      .limit(1);
    return results[0];
  }

  /**
   * Link a legacy pool to its on-chain `pool_id`. Returns a conflict result when the pool is
   * already linked to a different id or when the id is already linked to another pool.
   */
  async linkContractPool(poolId: string, contractPoolId: string): Promise<LinkContractPoolResult> {
    return await db.transaction(async (tx: DbTransaction) => {
      const [pool] = await tx
        .select()
        .from(lendingPools)
        .where(eq(lendingPools.id, poolId))
        .for('update')
        .limit(1);

      if (!pool) {
        throw new Error(`Lending pool ${poolId} not found`);
      }

      if (pool.contractPoolId === contractPoolId) {
        return { status: 'unchanged', pool };
      }

      if (pool.contractPoolId !== null && pool.contractPoolId !== contractPoolId) {
        return { status: 'conflict', reason: 'already_linked' };
      }

      const [other] = await tx
        .select()
        .from(lendingPools)
        .where(eq(lendingPools.contractPoolId, contractPoolId))
        .limit(1);

      if (other && other.id !== poolId) {
        return { status: 'conflict', reason: 'linked_elsewhere' };
      }

      const [updated] = await tx
        .update(lendingPools)
        .set({ contractPoolId })
        .where(eq(lendingPools.id, poolId))
        .returning();

      return { status: 'updated', pool: updated ?? pool };
    });
  }

  async getUserDeposits(poolId: string, depositorId: string): Promise<DepositPosition[]> {
    return db
      .select()
      .from(depositPositions)
      .where(
        and(eq(depositPositions.poolId, poolId), eq(depositPositions.depositorId, depositorId)),
      );
  }

  async getUserBorrows(poolId: string, borrowerId: string): Promise<BorrowPosition[]> {
    return db
      .select()
      .from(borrowPositions)
      .where(and(eq(borrowPositions.poolId, poolId), eq(borrowPositions.borrowerId, borrowerId)));
  }

  async getBorrowPositionsByPool(poolId: string): Promise<BorrowPosition[]> {
    return db.select().from(borrowPositions).where(eq(borrowPositions.poolId, poolId));
  }

  async getAllBorrowPositions(): Promise<BorrowPositionWithPool[]> {
    return db
      .select({
        ...getTableColumns(borrowPositions),
        poolAssetAddress: lendingPools.assetAddress,
        liquidationThreshold: lendingPools.liquidationThreshold,
      })
      .from(borrowPositions)
      .innerJoin(lendingPools, eq(borrowPositions.poolId, lendingPools.id));
  }

  private buildFilterConditions(filter: LendingPoolFilter): SQL[] {
    const conditions: SQL[] = [];

    if (filter.asset) {
      conditions.push(eq(lendingPools.asset, filter.asset));
    }

    if (filter.isActive !== undefined) {
      conditions.push(eq(lendingPools.isActive, filter.isActive));
    }

    return conditions;
  }
}

export const lendingRepository = new LendingRepository();
