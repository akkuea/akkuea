import type { AuthContext } from '../middleware/auth';
import { ApiError } from '../errors/ApiError';
import { lendingRepository, baseUnitsToDecimalString } from '../repositories/LendingRepository';
import { userRepository } from '../repositories/UserRepository';

import {
  CreatePoolDto,
  convertPoolParameters,
  DepositDto,
  WithdrawDto,
  BorrowDto,
  RepayDto,
  LiquidateDto,
  ContractPoolLinkDto,
} from '../dto/lending.dto';
import { positionService } from '../services/PositionService';
import { NotificationService } from '../services/NotificationService';
import { cacheService } from '../services/CacheService';
import { auditService } from '../services/AuditService';
import { stellarService } from '../services/StellarService';
import { isLiquidatorAuthorized } from '../utils/liquidatorAuth';
import { getDefiRwaContractId } from '../config/contracts';

const POOLS_CACHE_TTL = 10; // seconds
const POOLS_CACHE_PREFIX = 'lending:pools:';

export class LendingController {
  private static async resolveAuthenticatedUser(
    ctx: AuthContext,
  ): Promise<{ id: string; walletAddress?: string }> {
    return await ctx.getAuthenticatedUser();
  }

  /**
   * Helper method to create JSON responses
   */
  private static jsonResponse(data: unknown, status: number = 200): Response {
    return new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * Get paginated list of lending pools (cached for 10 seconds)
   */
  static async getPools(ctx: { query: Record<string, string | undefined> }): Promise<Response> {
    const query = ctx.query as Record<string, string | undefined>;
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 20;
    const asset = query.asset;
    const isActive = query.isActive !== undefined ? query.isActive === 'true' : undefined;

    const cacheKey = `${POOLS_CACHE_PREFIX}${page}:${limit}:${asset ?? ''}:${isActive ?? ''}`;
    const cached = await cacheService.get(cacheKey);
    if (cached) return this.jsonResponse(cached);

    const filter = asset || isActive !== undefined ? { asset, isActive } : undefined;
    const result = await lendingRepository.findPaginated({ page, limit }, filter);

    await cacheService.set(cacheKey, result, POOLS_CACHE_TTL);
    return this.jsonResponse(result);
  }

  /**
   * Get a single lending pool by ID
   */
  static async getPool(ctx: { params: { id: string } }): Promise<Response> {
    const { id } = ctx.params;

    const pool = await lendingRepository.findById(id);

    if (!pool) {
      throw new ApiError(404, 'NOT_FOUND', `Pool with id ${id} not found`);
    }

    return this.jsonResponse(pool);
  }

  /**
   * Create a lending pool. Operator only: the route is behind the internal
   * operations guard, so authorization comes from the operations key and the
   * operator wallet, not a user JWT. The operator wallet is recorded in the
   * audit log.
   *
   * The row is inserted inactive and activated only once create_pool is
   * confirmed on chain, so an active pool always has an on-chain counterpart.
   */
  static async createPool(ctx: {
    body: unknown;
    headers: Record<string, string | undefined>;
  }): Promise<Response> {
    const operatorWallet = ctx.headers['x-operator-wallet'];
    if (!operatorWallet || !/^G[A-Z2-7]{55}$/.test(operatorWallet)) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Verified operator identity is required');
    }

    const validationResult = CreatePoolDto.safeParse(ctx.body);
    if (!validationResult.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid pool data', {
        errors: validationResult.error.format(),
      });
    }

    const data = validationResult.data;
    const { database, chain } = convertPoolParameters(data);

    const contractId = getDefiRwaContractId();
    const adminPublicKey = process.env.STELLAR_ADMIN_PUBLIC_KEY;
    const adminSecret = process.env.STELLAR_ADMIN_SECRET;
    if (!contractId || !adminPublicKey || !adminSecret) {
      throw new ApiError(503, 'LENDING_NOT_CONFIGURED', 'Lending pool creation is not configured');
    }

    const pool = await lendingRepository.create({
      name: data.name,
      asset: data.asset,
      assetAddress: data.assetAddress,
      collateralFactor: database.collateralFactor,
      liquidationThreshold: database.liquidationThreshold,
      liquidationPenalty: database.liquidationPenalty,
      reserveFactor: database.reserveFactor,
      isActive: false,
    });

    // The database pool id is the contract's pool_id, so the two can be mapped.
    const submitted = await stellarService.createLendingPool({
      contractId,
      adminPublicKey,
      adminSecret,
      poolId: pool.id,
      name: data.name,
      asset: data.asset,
      assetAddress: data.assetAddress,
      collateralFactor: chain.collateralFactor,
      liquidationThreshold: chain.liquidationThreshold,
      liquidationPenalty: chain.liquidationPenalty,
      closeFactor: chain.closeFactor,
      reserveFactor: chain.reserveFactor,
    });

    if (submitted.status === 'failed') {
      // create_pool never landed, so the row stays inactive.
      throw new ApiError(502, 'CHAIN_REJECTED', 'The create_pool transaction failed on chain', {
        poolId: pool.id,
        txHash: submitted.txHash,
      });
    }

    if (submitted.status === 'unknown') {
      // The transaction may still land. Reporting a failure would release the
      // idempotency key and let a retry submit create_pool a second time, so
      // the row stays inactive with the submitted hash stored. The operator
      // confirms it later with confirmPoolCreation.
      const pending = await lendingRepository.update(pool.id, {
        creationTxHash: submitted.txHash,
      });
      return this.jsonResponse(pending, 202);
    }

    const activated = await lendingRepository.update(pool.id, {
      isActive: true,
      creationTxHash: submitted.txHash,
    });

    await auditService.logAction({
      actor: operatorWallet,
      action: 'lending.pool_create',
      entityType: 'lending_pool',
      entityId: pool.id,
      afterValue: { ...activated, txHash: submitted.txHash },
    });

    await cacheService.invalidate(`${POOLS_CACHE_PREFIX}*`);
    return this.jsonResponse(activated, 201);
  }

  /**
   * Confirms an on-chain create_pool that was still pending when it was
   * submitted. Reads the hash stored on the inactive row and activates it once
   * Soroban RPC reports success, so a create_pool that landed after the submit
   * poll window is not left inactive forever. Operator only, same guard as
   * createPool.
   */
  static async confirmPoolCreation(ctx: {
    params: { id: string };
    headers: Record<string, string | undefined>;
  }): Promise<Response> {
    const operatorWallet = ctx.headers['x-operator-wallet'];
    if (!operatorWallet || !/^G[A-Z2-7]{55}$/.test(operatorWallet)) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Verified operator identity is required');
    }

    const { id } = ctx.params;
    const pool = await lendingRepository.findById(id);
    if (!pool) {
      throw new ApiError(404, 'NOT_FOUND', `Pool with id ${id} not found`);
    }
    if (pool.isActive) {
      return this.jsonResponse(pool);
    }

    const txHash = pool.creationTxHash;
    if (!txHash) {
      throw new ApiError(
        409,
        'NO_PENDING_TX',
        `Pool ${id} has no submitted create_pool transaction to confirm`,
      );
    }

    const outcome = await stellarService.getSorobanTransactionOutcome(txHash);
    if (outcome === 'failed') {
      throw new ApiError(502, 'CHAIN_REJECTED', 'The create_pool transaction failed on chain', {
        poolId: pool.id,
        txHash,
      });
    }
    if (outcome !== 'success') {
      // Not included yet; the caller can confirm again.
      return this.jsonResponse(pool, 202);
    }

    const activated = await lendingRepository.update(pool.id, { isActive: true });

    await auditService.logAction({
      actor: operatorWallet,
      action: 'lending.pool_create',
      entityType: 'lending_pool',
      entityId: pool.id,
      afterValue: { ...activated, txHash },
    });

    await cacheService.invalidate(`${POOLS_CACHE_PREFIX}*`);
    return this.jsonResponse(activated);
  }

  /**
   * Deposit into a lending pool (auth required)
   */
  static async deposit(
    ctx: AuthContext & {
      params: { id: string };
      body: unknown;
    },
  ): Promise<Response> {
    const { id: poolId } = ctx.params;
    const user = await this.resolveAuthenticatedUser(ctx);

    const validationResult = DepositDto.safeParse(ctx.body);
    if (!validationResult.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid deposit data', {
        errors: validationResult.error.format(),
      });
    }

    const { amount } = validationResult.data;

    const pool = await lendingRepository.findActivePool(poolId);
    if (!pool) {
      throw new ApiError(404, 'NOT_FOUND', `Active pool with id ${poolId} not found`);
    }

    const position = await lendingRepository.deposit(poolId, user.id, amount, amount);

    await cacheService.invalidate(`${POOLS_CACHE_PREFIX}*`);
    return this.jsonResponse(position);
  }

  /**
   * Withdraw from a lending pool (auth required)
   */
  static async withdraw(
    ctx: AuthContext & {
      params: { id: string };
      body: unknown;
    },
  ): Promise<Response> {
    const { id: poolId } = ctx.params;
    const user = await this.resolveAuthenticatedUser(ctx);

    const validationResult = WithdrawDto.safeParse(ctx.body);
    if (!validationResult.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid withdrawal data', {
        errors: validationResult.error.format(),
      });
    }

    const { amount } = validationResult.data;

    const pool = await lendingRepository.findActivePool(poolId);
    if (!pool) {
      throw new ApiError(404, 'NOT_FOUND', `Active pool with id ${poolId} not found`);
    }

    const position = await lendingRepository.withdraw(poolId, user.id, amount);
    if (!position) {
      throw new ApiError(404, 'NOT_FOUND', 'No deposit position found for this user in this pool');
    }

    await cacheService.invalidate(`${POOLS_CACHE_PREFIX}*`);
    return this.jsonResponse(position);
  }

  /**
   * Borrow from a lending pool (auth required)
   */
  static async borrow(
    ctx: AuthContext & {
      params: { id: string };
      body: unknown;
    },
  ): Promise<Response> {
    const { id: poolId } = ctx.params;
    const user = await this.resolveAuthenticatedUser(ctx);

    const validationResult = BorrowDto.safeParse(ctx.body);
    if (!validationResult.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid borrow data', {
        errors: validationResult.error.format(),
      });
    }

    const { borrowAmount, collateralAmount, collateralAsset } = validationResult.data;

    const pool = await lendingRepository.findActivePool(poolId);
    if (!pool) {
      throw new ApiError(404, 'NOT_FOUND', `Active pool with id ${poolId} not found`);
    }

    if (collateralAsset === pool.assetAddress) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        "Collateral asset cannot be the pool's own asset",
      );
    }

    if (parseFloat(pool.availableLiquidity) < parseFloat(borrowAmount)) {
      throw new ApiError(400, 'INSUFFICIENT_LIQUIDITY', 'Insufficient liquidity in pool');
    }

    const position = await lendingRepository.borrow(poolId, user.id, {
      borrowAmount,
      collateralAmount,
      collateralAsset,
    });

    await cacheService.invalidate(`${POOLS_CACHE_PREFIX}*`);
    return this.jsonResponse(position);
  }

  /**
   * Repay a loan (auth required)
   */
  static async repay(
    ctx: AuthContext & {
      params: { id: string };
      body: unknown;
    },
  ): Promise<Response> {
    const { id: poolId } = ctx.params;
    const user = await this.resolveAuthenticatedUser(ctx);

    const validationResult = RepayDto.safeParse(ctx.body);
    if (!validationResult.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid repayment data', {
        errors: validationResult.error.format(),
      });
    }

    const { amount } = validationResult.data;

    const pool = await lendingRepository.findById(poolId);
    if (!pool) {
      throw new ApiError(404, 'NOT_FOUND', `Pool with id ${poolId} not found`);
    }

    const position = await lendingRepository.repay(poolId, user.id, amount);
    if (!position) {
      throw new ApiError(404, 'NOT_FOUND', 'No borrow position found for this user in this pool');
    }

    await cacheService.invalidate(`${POOLS_CACHE_PREFIX}*`);

    // Send repayment processed notification
    const notificationService = new NotificationService();
    await notificationService.notifyRepaymentProcessed(
      user.id,
      poolId,
      parseFloat(amount),
      'IN_APP',
    );

    return this.jsonResponse(position);
  }

  /**
   * Link a legacy database pool to its on-chain pool id (internal operations only).
   * The on-chain pool must exist and hold the same asset address as the database pool.
   */
  static async linkContractPool(ctx: {
    params: { id: string };
    body: unknown;
    headers: Record<string, string | undefined>;
  }): Promise<Response> {
    const { id: poolId } = ctx.params;

    const validationResult = ContractPoolLinkDto.safeParse(ctx.body);
    if (!validationResult.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid contractPoolId', {
        errors: validationResult.error.format(),
      });
    }
    const { contractPoolId } = validationResult.data;

    const pool = await lendingRepository.findById(poolId);
    if (!pool) {
      throw new ApiError(404, 'NOT_FOUND', `Pool with id ${poolId} not found`);
    }

    if (pool.contractPoolId === contractPoolId) {
      return this.jsonResponse(pool);
    }

    if (pool.contractPoolId) {
      throw new ApiError(
        409,
        'CONTRACT_POOL_CONFLICT',
        `Pool ${poolId} is already linked to contract pool ${pool.contractPoolId}`,
      );
    }

    const existingLink = await lendingRepository.findByContractPoolId(contractPoolId);
    if (existingLink && existingLink.id !== poolId) {
      throw new ApiError(
        409,
        'CONTRACT_POOL_CONFLICT',
        `Contract pool ${contractPoolId} is already linked to pool ${existingLink.id}`,
      );
    }

    const contractId = getDefiRwaContractId();
    if (!contractId) {
      throw new ApiError(500, 'CONTRACT_NOT_CONFIGURED', 'defi-rwa contract is not configured');
    }

    let onChainPool: { assetAddress: string } | null = null;
    try {
      onChainPool = await stellarService.simulateGetPool(contractId, contractPoolId);
    } catch (err) {
      throw new ApiError(
        400,
        'INVALID_CONTRACT_POOL',
        `Unable to read on-chain pool ${contractPoolId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!onChainPool) {
      throw new ApiError(
        400,
        'INVALID_CONTRACT_POOL',
        `On-chain pool ${contractPoolId} does not exist`,
      );
    }

    if (onChainPool.assetAddress !== pool.assetAddress) {
      throw new ApiError(
        400,
        'ASSET_MISMATCH',
        `On-chain pool ${contractPoolId} asset address does not match pool ${poolId}`,
      );
    }

    const linkResult = await lendingRepository.linkContractPool(poolId, contractPoolId);
    if (linkResult.status === 'conflict') {
      const message =
        linkResult.reason === 'already_linked'
          ? `Pool ${poolId} is already linked to another contract pool`
          : `Contract pool ${contractPoolId} is already linked to another pool`;
      throw new ApiError(409, 'CONTRACT_POOL_CONFLICT', message);
    }

    if (linkResult.status === 'updated') {
      await cacheService.invalidate(`${POOLS_CACHE_PREFIX}*`);
    }
    return this.jsonResponse(linkResult.pool);
  }

  /**
   * Reconcile a confirmed on-chain liquidation with database state (liquidator role required).
   * The API never builds, signs or submits liquidation transactions.
   */
  static async liquidate(ctx: {
    params: { id: string; borrowerId: string };
    body: unknown;
    headers: Record<string, string | undefined>;
  }): Promise<Response> {
    if (!isLiquidatorAuthorized(ctx.headers)) {
      throw new ApiError(403, 'FORBIDDEN', 'Liquidator access required');
    }

    const { id: poolId, borrowerId } = ctx.params;
    const positionId = `${poolId}-${borrowerId}`;

    const validationResult = LiquidateDto.safeParse(ctx.body);
    if (!validationResult.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'txHash must be a 64-character hex string', {
        errors: validationResult.error.format(),
      });
    }
    const { txHash } = validationResult.data;

    const pool = await lendingRepository.findById(poolId);
    if (!pool) {
      throw new ApiError(404, 'NOT_FOUND', `Pool with id ${poolId} not found`);
    }

    const borrower = await userRepository.findById(borrowerId);
    if (!borrower || !borrower.walletAddress) {
      throw new ApiError(404, 'NOT_FOUND', `Borrower ${borrowerId} not found`);
    }

    const contractId = getDefiRwaContractId();
    if (!contractId) {
      throw new ApiError(500, 'CONTRACT_NOT_CONFIGURED', 'defi-rwa contract is not configured');
    }

    const onChainPoolId = pool.contractPoolId ?? pool.id;

    let verified;
    try {
      verified = await stellarService.verifyLiquidationTransaction(
        txHash,
        contractId,
        onChainPoolId,
        borrower.walletAddress,
      );
    } catch (err) {
      throw new ApiError(
        400,
        'INVALID_LIQUIDATION_TRANSACTION',
        err instanceof Error ? err.message : 'Unable to verify liquidation transaction',
      );
    }

    const decimals = 7;
    const badDebt = verified.badDebt
      ? {
          amount: baseUnitsToDecimalString(verified.badDebt.amount, decimals),
          coveredByReserves: baseUnitsToDecimalString(verified.badDebt.coveredByReserves, decimals),
          socialized: baseUnitsToDecimalString(verified.badDebt.socialized, decimals),
        }
      : undefined;

    const result = await lendingRepository.reconcileLiquidation({
      txHash,
      poolId,
      borrowerId,
      returnedPosition: {
        principal: verified.returnedPosition.principal,
        collateralAmount: verified.returnedPosition.collateralAmount,
      },
      debtRepaid: verified.liquidation.debtRepaid,
      collateralSeized: verified.liquidation.collateralSeized,
      badDebt,
      decimals,
    });

    if (result.unmatched) {
      throw new ApiError(
        409,
        'POSITION_NOT_FOUND',
        `Borrow position for borrower ${borrowerId} in pool ${poolId} not found`,
      );
    }

    if (result.applied) {
      await cacheService.invalidate(`${POOLS_CACHE_PREFIX}*`);

      const notificationService = new NotificationService();
      await notificationService.notifyLiquidationExecuted(
        borrowerId,
        positionId,
        Number(result.debtRepaid),
        Number(result.collateralSeized),
        'IN_APP',
      );
    }

    return this.jsonResponse({
      positionId,
      poolId,
      borrowerId,
      txHash,
      debtRepaid: result.debtRepaid,
      collateralSeized: result.collateralSeized,
      closed: result.closed,
      ...(result.badDebt ? { badDebt: result.badDebt } : {}),
      ...(result.reconciled ? { reconciled: true } : {}),
    });
  }

  /**
   * Get user's deposit positions in a pool
   */
  static async getUserDeposits(ctx: {
    params: { id: string; address: string };
  }): Promise<Response> {
    const { id: poolId, address } = ctx.params;
    if (!positionService.validateAddress(address)) {
      throw new ApiError(400, 'INVALID_ADDRESS', 'Invalid Stellar address format');
    }

    const deposits = await positionService.getUserDeposits(poolId, address);

    return this.jsonResponse(deposits);
  }

  /**
   * Get user's borrow positions in a pool
   */
  static async getUserBorrows(ctx: { params: { id: string; address: string } }): Promise<Response> {
    const { id: poolId, address } = ctx.params;
    if (!positionService.validateAddress(address)) {
      throw new ApiError(400, 'INVALID_ADDRESS', 'Invalid Stellar address format');
    }

    const borrows = await positionService.getUserBorrows(poolId, address);

    return this.jsonResponse(borrows);
  }

  /**
   * Get user position summary in a pool
   */
  static async getUserPositionSummary(ctx: {
    params: { id: string; address: string };
  }): Promise<Response> {
    const { id: poolId, address } = ctx.params;
    if (!positionService.validateAddress(address)) {
      throw new ApiError(400, 'INVALID_ADDRESS', 'Invalid Stellar address format');
    }

    const summary = await positionService.getPositionSummary(poolId, address);

    return this.jsonResponse(summary);
  }
}
