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
import { BaseRepository } from './BaseRepository';
import { computeRepayment } from '../utils/repayment';
import { logger } from '../utils/logger';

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
  coveredByReserves: boolean;
  socialized: boolean;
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

  async withdraw(
    poolId: string,
    depositorId: string,
    amount: string,
  ): Promise<DepositPosition | undefined> {
    return await db.transaction(async (tx: DbTransaction) => {
      const [existing] = await tx
        .select()
        .from(depositPositions)
        .where(
          and(eq(depositPositions.poolId, poolId), eq(depositPositions.depositorId, depositorId)),
        )
        .limit(1);

      if (!existing) return undefined;

      const newAmount = parseFloat(existing.amount) - parseFloat(amount);
      const newShares = parseFloat(existing.shares) - parseFloat(amount);

      const [updated] = await tx
        .update(depositPositions)
        .set({
          amount: Math.max(0, newAmount).toFixed(7),
          shares: Math.max(0, newShares).toFixed(7),
        })
        .where(eq(depositPositions.id, existing.id))
        .returning();

      await tx
        .update(lendingPools)
        .set({
          totalDeposits: sql`GREATEST(${lendingPools.totalDeposits}::numeric - ${amount}::numeric, 0)`,
          availableLiquidity: sql`GREATEST(${lendingPools.availableLiquidity}::numeric - ${amount}::numeric, 0)`,
          utilizationRate: sql`CASE WHEN GREATEST(${lendingPools.totalDeposits}::numeric - ${amount}::numeric, 0) = 0 THEN 0 ELSE (${lendingPools.totalBorrows}::numeric / GREATEST(${lendingPools.totalDeposits}::numeric - ${amount}::numeric, 0)) * 100 END`,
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

      // Insert the transaction row first. The unique index on `hash` guarantees that a
      // concurrent confirmation of the same txHash fails here and is handled as a duplicate.
      const insertedRows = await tx
        .insert(transactions)
        .values({
          userId: borrowerId,
          poolId,
          transactionType: 'liquidation',
          amount: debtRepaidStr,
          status: 'confirmed',
          hash: txHash,
          metadata: {
            liquidation: true,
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
        // exceeds the stored database debt, so clamp the subtraction at zero.
        await tx.delete(borrowPositions).where(eq(borrowPositions.id, position.id));

        const newTotalBorrows = clampSubtract(
          decimalStringToBaseUnits(pool?.totalBorrows ?? '0', decimals),
          dbTotalDebt,
        );
        const newAvailableLiquidity =
          decimalStringToBaseUnits(pool?.availableLiquidity ?? '0', decimals) + debtRepaid;
        const totalDeposits = decimalStringToBaseUnits(pool?.totalDeposits ?? '0', decimals);

        const totalBorrowsStr = toFixed7(newTotalBorrows, decimals);
        const availableLiquidityStr = toFixed7(newAvailableLiquidity, decimals);
        const utilizationRateStr =
          totalDeposits === 0n
            ? '0.0000'
            : ((Number(newTotalBorrows) / Number(totalDeposits)) * 100).toFixed(4);

        await tx
          .update(lendingPools)
          .set({
            totalBorrows: totalBorrowsStr,
            availableLiquidity: availableLiquidityStr,
            utilizationRate: utilizationRateStr,
          })
          .where(eq(lendingPools.id, poolId));
      } else {
        // Partial liquidation: reduce debt and collateral by the verified event amounts,
        // clamping at zero and flagging reconciliation when DB values were smaller.
        const principalReduction = debtRepaid;
        const newPrincipal = clampSubtract(dbPrincipal, principalReduction);
        if (dbPrincipal < principalReduction) reconciled = true;

        const interestReduction = clampSubtract(dbAccruedInterest, debtRepaid - dbPrincipal);
        const newAccruedInterest = clampSubtract(dbAccruedInterest, interestReduction);

        const newCollateral = clampSubtract(dbCollateral, collateralSeized);
        if (dbCollateral < collateralSeized) reconciled = true;

        await tx
          .update(borrowPositions)
          .set({
            principal: toFixed7(newPrincipal, decimals),
            accruedInterest: toFixed7(newAccruedInterest, decimals),
            collateralAmount: toFixed7(newCollateral, decimals),
          })
          .where(eq(borrowPositions.id, position.id));

        const newTotalBorrows = clampSubtract(
          decimalStringToBaseUnits(pool?.totalBorrows ?? '0', decimals),
          dbTotalDebt - (newPrincipal + newAccruedInterest),
        );
        const newAvailableLiquidity =
          decimalStringToBaseUnits(pool?.availableLiquidity ?? '0', decimals) + debtRepaid;
        const totalDeposits = decimalStringToBaseUnits(pool?.totalDeposits ?? '0', decimals);

        const totalBorrowsStr = toFixed7(newTotalBorrows, decimals);
        const availableLiquidityStr = toFixed7(newAvailableLiquidity, decimals);
        const utilizationRateStr =
          totalDeposits === 0n
            ? '0.0000'
            : ((Number(newTotalBorrows) / Number(totalDeposits)) * 100).toFixed(4);

        await tx
          .update(lendingPools)
          .set({
            totalBorrows: totalBorrowsStr,
            availableLiquidity: availableLiquidityStr,
            utilizationRate: utilizationRateStr,
          })
          .where(eq(lendingPools.id, poolId));
      }

      const [updatedTx] = await tx
        .update(transactions)
        .set({
          metadata: {
            liquidation: true,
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

  /**
   * Link a legacy pool to its on-chain `pool_id`. Returns a conflict result when the pool is
   * already linked to a different id or when the id is already linked to another pool.
   */
  async linkContractPool(
    poolId: string,
    contractPoolId: string,
  ): Promise<LinkContractPoolResult> {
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
