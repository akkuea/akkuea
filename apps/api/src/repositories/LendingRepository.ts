import { eq, and, sql, getTableColumns, type SQL } from 'drizzle-orm';
import { db } from '../db';
import {
  lendingPools,
  depositPositions,
  borrowPositions,
  type LendingPool,
  type NewLendingPool,
  type DepositPosition,
  type NewDepositPosition,
  type BorrowPosition,
  type NewBorrowPosition,
} from '../db/schema';
import type { DbTransaction } from '../db/types';
import { ApiError } from '../errors/ApiError';
import { BaseRepository } from './BaseRepository';
import { computeRepayment } from '../utils/repayment';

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

  async liquidate(poolId: string, borrowerId: string): Promise<BorrowPosition | undefined> {
    return await db.transaction(async (tx) => {
      const [position] = await tx
        .select()
        .from(borrowPositions)
        .where(and(eq(borrowPositions.poolId, poolId), eq(borrowPositions.borrowerId, borrowerId)))
        .limit(1);

      if (!position) return undefined;

      const principal = parseFloat(position.principal);
      const accruedInterest = parseFloat(position.accruedInterest);
      const totalDebt = principal + accruedInterest;

      await tx.delete(borrowPositions).where(eq(borrowPositions.id, position.id));

      await tx
        .update(lendingPools)
        .set({
          totalBorrows: sql`GREATEST(${lendingPools.totalBorrows}::numeric - ${totalDebt.toFixed(7)}::numeric, 0)`,
          availableLiquidity: sql`${lendingPools.availableLiquidity}::numeric + ${principal.toFixed(7)}::numeric`,
          utilizationRate: sql`CASE WHEN ${lendingPools.totalDeposits}::numeric = 0 THEN 0 ELSE (GREATEST(${lendingPools.totalBorrows}::numeric - ${totalDebt.toFixed(7)}::numeric, 0) / ${lendingPools.totalDeposits}::numeric) * 100 END`,
        })
        .where(eq(lendingPools.id, poolId));

      return position;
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
