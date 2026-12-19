/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, beforeAll, afterAll, beforeEach, mock } from 'bun:test';
import { Elysia } from 'elysia';
import { lendingRoutes } from '../routes/lending';
import { errorHandler } from '../middleware/errorHandler';
import {
  CreatePoolDto,
  convertPoolParameters,
  DepositDto,
  WithdrawDto,
  BorrowDto,
  RepayDto,
} from '../dto/lending.dto';
import { LendingController } from '../controllers/LendingController';
import { lendingRepository } from '../repositories/LendingRepository';
import { stellarService } from '../services/StellarService';
import { auditService } from '../services/AuditService';
import { cacheService } from '../services/CacheService';
import jwt from 'jsonwebtoken';
import { VALID_STELLAR_ADDRESS, VALID_UUID } from '@akkuea/shared';

process.env.OPERATIONS_BACKEND_CREDENTIAL = 'test-ops-secret';
process.env.STELLAR_ADMIN_PUBLIC_KEY = 'GCO5CVUVFNX4KZQMYCALTJ5QSG6USOVLFQ74AQCCX7TGJKBNZ33KC5ZC';
process.env.STELLAR_ADMIN_SECRET = `S${'A'.repeat(55)}`;

const TEST_WALLET = 'GCO5CVUVFNX4KZQMYCALTJ5QSG6USOVLFQ74AQCCX7TGJKBNZ33KC5ZC'; // Unique wallet for lending tests
const TEST_CONTRACT_ID = 'CBFQV2RY5VHVFU3HT2I72FLXWY5YNZC37LWJSOZQCX45B76NBO4YZHM4';

const validPoolBody = {
  name: 'USDC Lending Pool',
  asset: 'USDC',
  assetAddress: TEST_CONTRACT_ID,
  collateralFactor: '0.75',
  liquidationThreshold: '0.80',
  liquidationPenalty: '0.05',
  closeFactor: '0.5',
  reserveFactor: 1000,
};

describe('Lending DTO Validation', () => {
  describe('CreatePoolDto', () => {
    it('should accept valid pool data', () => {
      expect(CreatePoolDto.safeParse(validPoolBody).success).toBe(true);
    });

    it('should reject missing name', () => {
      expect(CreatePoolDto.safeParse({ ...validPoolBody, name: undefined }).success).toBe(false);
    });

    it('should reject an account address for assetAddress', () => {
      expect(
        CreatePoolDto.safeParse({ ...validPoolBody, assetAddress: TEST_WALLET }).success,
      ).toBe(false);
    });

    it('should reject a collateral factor above 1', () => {
      expect(CreatePoolDto.safeParse({ ...validPoolBody, collateralFactor: '500' }).success).toBe(
        false,
      );
    });

    it('should reject a liquidation threshold below the collateral factor', () => {
      expect(
        CreatePoolDto.safeParse({
          ...validPoolBody,
          collateralFactor: '0.9',
          liquidationThreshold: '0.8',
        }).success,
      ).toBe(false);
    });

    it('should reject a liquidation penalty above the cap', () => {
      expect(
        CreatePoolDto.safeParse({ ...validPoolBody, liquidationPenalty: '0.6' }).success,
      ).toBe(false);
    });

    it('should reject a close factor of 0', () => {
      expect(CreatePoolDto.safeParse({ ...validPoolBody, closeFactor: '0' }).success).toBe(false);
    });

    it('should reject a reserve factor above 10000', () => {
      expect(CreatePoolDto.safeParse({ ...validPoolBody, reserveFactor: 10001 }).success).toBe(
        false,
      );
    });
  });

  describe('convertPoolParameters', () => {
    it('scales fractions to database decimals and to the contract PRECISION', () => {
      const input = CreatePoolDto.parse(validPoolBody);
      const { database, chain } = convertPoolParameters(input);

      expect(database).toEqual({
        collateralFactor: '0.75',
        liquidationThreshold: '0.80',
        liquidationPenalty: '0.05',
        reserveFactor: 1000,
      });
      expect(chain.collateralFactor).toBe(750000000000000000n);
      expect(chain.liquidationThreshold).toBe(800000000000000000n);
      expect(chain.liquidationPenalty).toBe(50000000000000000n);
      expect(chain.closeFactor).toBe(500000000000000000n);
      expect(chain.reserveFactor).toBe(1000);
    });
  });

  describe('DepositDto', () => {
    it('should accept valid amount string', () => {
      const result = DepositDto.safeParse({ amount: '100.5' });
      expect(result.success).toBe(true);
    });

    it('should reject zero amount', () => {
      const result = DepositDto.safeParse({ amount: '0' });
      expect(result.success).toBe(false);
    });

    it('should reject negative amount', () => {
      const result = DepositDto.safeParse({ amount: '-10' });
      expect(result.success).toBe(false);
    });

    it('should reject non-numeric string', () => {
      const result = DepositDto.safeParse({ amount: 'abc' });
      expect(result.success).toBe(false);
    });
  });

  describe('BorrowDto', () => {
    it('should accept valid borrow data', () => {
      const result = BorrowDto.safeParse({
        borrowAmount: '1000',
        collateralAmount: '1500',
        collateralAsset: VALID_STELLAR_ADDRESS,
      });
      expect(result.success).toBe(true);
    });

    it('should reject missing collateral asset', () => {
      const result = BorrowDto.safeParse({
        borrowAmount: '1000',
        collateralAmount: '1500',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('WithdrawDto', () => {
    it('should accept valid amount', () => {
      const result = WithdrawDto.safeParse({ amount: '50.25' });
      expect(result.success).toBe(true);
    });
  });

  describe('RepayDto', () => {
    it('should accept valid amount', () => {
      const result = RepayDto.safeParse({ amount: '200' });
      expect(result.success).toBe(true);
    });
  });
});

describe('Lending Routes', () => {
  let app: any;

  beforeAll(() => {
    app = new Elysia().use(errorHandler).use(lendingRoutes);
  });

  describe('GET /lending/pools', () => {
    it('should return 200 with paginated structure or handle DB absence', async () => {
      const response = await app.handle(
        new Request('http://localhost/lending/pools?page=1&limit=10'),
      );
      // Without DB, may return 500; with DB, returns 200
      expect([200, 500]).toContain(response.status);
      if (response.status === 200) {
        const body = await response.json();
        expect(body.data).toBeDefined();
        expect(body.pagination).toBeDefined();
      }
    });
  });

  describe('POST /lending/pools (operator only)', () => {
    const operatorHeaders = {
      'x-internal-api-key': 'test-ops-secret',
      'x-operator-wallet': TEST_WALLET,
    };

    it('should return 403 for a user JWT without the operations key', async () => {
      const validToken = jwt.sign(
        { id: VALID_UUID, walletAddress: VALID_STELLAR_ADDRESS },
        process.env.JWT_SECRET || 'super-secret-default-key-for-dev',
      );

      const response = await app.handle(
        new Request('http://localhost/lending/pools', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validToken}`,
          },
          body: JSON.stringify(validPoolBody),
        }),
      );
      expect(response.status).toBe(403);
    });

    it('should reject invalid body with validation error', async () => {
      const response = await app.handle(
        new Request('http://localhost/lending/pools', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...operatorHeaders },
          body: JSON.stringify({ name: '' }),
        }),
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toBe('VALIDATION_ERROR');
    });

    it('should require an Idempotency-Key', async () => {
      const response = await app.handle(
        new Request('http://localhost/lending/pools', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...operatorHeaders },
          body: JSON.stringify(validPoolBody),
        }),
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toBe('IDEMPOTENCY_KEY_REQUIRED');
    });
  });

  describe('GET /lending/pools/:id', () => {
    it('should return pool when id is provided', async () => {
      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}`),
      );
      expect([200, 404, 500]).toContain(response.status);
    });
  });

  describe('POST /lending/pools/:id/deposit (auth + validation)', () => {
    it('should return 401 without auth', async () => {
      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}/deposit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount: '100' }),
        }),
      );
      expect(response.status).toBe(401);
    });

    it('should reject invalid amount', async () => {
      const validToken = jwt.sign(
        { id: VALID_UUID, walletAddress: VALID_STELLAR_ADDRESS },
        process.env.JWT_SECRET || 'super-secret-default-key-for-dev',
      );

      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}/deposit`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validToken}`,
          },
          body: JSON.stringify({ amount: '0' }),
        }),
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /lending/pools/:id/withdraw (auth)', () => {
    it('should return 401 without auth', async () => {
      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}/withdraw`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount: '50' }),
        }),
      );
      expect(response.status).toBe(401);
    });
  });

  describe('POST /lending/pools/:id/borrow (auth + validation)', () => {
    it('should return 401 without auth', async () => {
      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}/borrow`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            borrowAmount: '1000',
            collateralAmount: '1500',
            collateralAsset: TEST_WALLET,
          }),
        }),
      );
      expect(response.status).toBe(401);
    });

    it('should reject invalid body', async () => {
      const validToken = jwt.sign(
        { id: VALID_UUID, walletAddress: VALID_STELLAR_ADDRESS },
        process.env.JWT_SECRET || 'super-secret-default-key-for-dev',
      );
      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}/borrow`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validToken}`,
          },
          body: JSON.stringify({ borrowAmount: '0' }),
        }),
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /lending/pools/:id/repay (auth)', () => {
    it('should return 401 without auth', async () => {
      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}/repay`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount: '100' }),
        }),
      );
      expect(response.status).toBe(401);
    });
  });

  describe('GET /lending/pools/:id/user/:address/deposits', () => {
    it('should return 200, 404 or 500 with valid params', async () => {
      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}/user/${TEST_WALLET}/deposits`),
      );
      expect([200, 404, 500]).toContain(response.status);
    });
  });

  describe('GET /lending/pools/:id/user/:address/borrows', () => {
    it('should return 200, 404 or 500 with valid params', async () => {
      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}/user/${TEST_WALLET}/borrows`),
      );
      expect([200, 404, 500]).toContain(response.status);
    });
  });

  describe('GET /lending/pools/:id/user/:address/summary', () => {
    it('should reject malformed Stellar addresses', async () => {
      const response = await app.handle(
        new Request(`http://localhost/lending/pools/${VALID_UUID}/user/INVALID_ADDRESS/summary`),
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toBe('VALIDATION_ERROR');
      expect(body.details.source).toBe('params');
      expect(body.details.errors.address).toContain('Invalid Stellar address format');
    });
  });
});

describe('LendingController pool creation and confirmation', () => {
  const original = {
    create: lendingRepository.create,
    update: lendingRepository.update,
    findById: lendingRepository.findById,
    createLendingPool: stellarService.createLendingPool,
    getSorobanTransactionOutcome: stellarService.getSorobanTransactionOutcome,
    logAction: auditService.logAction,
    invalidate: cacheService.invalidate,
  };

  let createMock: ReturnType<typeof mock>;
  let updateMock: ReturnType<typeof mock>;
  let findByIdMock: ReturnType<typeof mock>;
  let createPoolMock: ReturnType<typeof mock>;
  let txOutcomeMock: ReturnType<typeof mock>;
  let logActionMock: ReturnType<typeof mock>;

  beforeEach(() => {
    createMock = mock(async (data: Record<string, unknown>) => ({ id: VALID_UUID, ...data }));
    updateMock = mock(async (id: string, data: Record<string, unknown>) => ({ id, ...data }));
    findByIdMock = mock(async (id: string) => ({ id }));
    createPoolMock = mock(async () => ({ txHash: 'a'.repeat(64), status: 'success' as const }));
    txOutcomeMock = mock(async () => 'success' as const);
    logActionMock = mock(async () => undefined);

    (lendingRepository as any).create = createMock;
    (lendingRepository as any).update = updateMock;
    (lendingRepository as any).findById = findByIdMock;
    (stellarService as any).createLendingPool = createPoolMock;
    (stellarService as any).getSorobanTransactionOutcome = txOutcomeMock;
    (auditService as any).logAction = logActionMock;
    (cacheService as any).invalidate = mock(async () => undefined);
  });

  afterAll(() => {
    (lendingRepository as any).create = original.create;
    (lendingRepository as any).update = original.update;
    (lendingRepository as any).findById = original.findById;
    (stellarService as any).createLendingPool = original.createLendingPool;
    (stellarService as any).getSorobanTransactionOutcome = original.getSorobanTransactionOutcome;
    (auditService as any).logAction = original.logAction;
    (cacheService as any).invalidate = original.invalidate;
  });

  it('rejects an unverified operator wallet with 401', async () => {
    await expect(
      LendingController.createPool({ body: validPoolBody, headers: {} }),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('inserts the pool inactive, submits create_pool with the UUID and activates it', async () => {
    const response = await LendingController.createPool({
      body: validPoolBody,
      headers: { 'x-operator-wallet': TEST_WALLET },
    });

    expect(response.status).toBe(201);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({
      collateralFactor: '0.75',
      liquidationThreshold: '0.80',
      liquidationPenalty: '0.05',
      isActive: false,
    });

    expect(createPoolMock).toHaveBeenCalledTimes(1);
    expect(createPoolMock.mock.calls[0]?.[0]).toMatchObject({
      poolId: VALID_UUID,
      assetAddress: TEST_CONTRACT_ID,
      collateralFactor: 750000000000000000n,
      liquidationThreshold: 800000000000000000n,
      liquidationPenalty: 50000000000000000n,
      closeFactor: 500000000000000000n,
      reserveFactor: 1000,
    });

    expect(updateMock).toHaveBeenCalledWith(
      VALID_UUID,
      expect.objectContaining({ isActive: true, creationTxHash: 'a'.repeat(64) }),
    );
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: TEST_WALLET,
        action: 'lending.pool_create',
        entityId: VALID_UUID,
      }),
    );
  });

  it('leaves the row inactive and reports the error when create_pool fails', async () => {
    createPoolMock.mockResolvedValueOnce({ txHash: 'b'.repeat(64), status: 'failed' });

    await expect(
      LendingController.createPool({
        body: validPoolBody,
        headers: { 'x-operator-wallet': TEST_WALLET },
      }),
    ).rejects.toMatchObject({ statusCode: 502 });

    expect(updateMock).not.toHaveBeenCalled();
    expect(logActionMock).not.toHaveBeenCalled();
  });

  it('stores the submitted hash and leaves the row inactive when the create_pool result is unknown', async () => {
    createPoolMock.mockResolvedValueOnce({ txHash: 'c'.repeat(64), status: 'unknown' });

    const response = await LendingController.createPool({
      body: validPoolBody,
      headers: { 'x-operator-wallet': TEST_WALLET },
    });

    expect(response.status).toBe(202);
    expect(updateMock).toHaveBeenCalledWith(VALID_UUID, { creationTxHash: 'c'.repeat(64) });
    expect(logActionMock).not.toHaveBeenCalled();
  });

  it('activates the row when a pending create_pool is confirmed on chain', async () => {
    findByIdMock.mockResolvedValueOnce({
      id: VALID_UUID,
      isActive: false,
      creationTxHash: 'c'.repeat(64),
    });
    txOutcomeMock.mockResolvedValueOnce('success');

    const response = await LendingController.confirmPoolCreation({
      params: { id: VALID_UUID },
      headers: { 'x-operator-wallet': TEST_WALLET },
    });

    expect(response.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith(VALID_UUID, { isActive: true });
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: TEST_WALLET,
        action: 'lending.pool_create',
        entityId: VALID_UUID,
      }),
    );
  });

  it('leaves the row inactive when the confirmed transaction failed', async () => {
    findByIdMock.mockResolvedValueOnce({
      id: VALID_UUID,
      isActive: false,
      creationTxHash: 'd'.repeat(64),
    });
    txOutcomeMock.mockResolvedValueOnce('failed');

    await expect(
      LendingController.confirmPoolCreation({
        params: { id: VALID_UUID },
        headers: { 'x-operator-wallet': TEST_WALLET },
      }),
    ).rejects.toMatchObject({ statusCode: 502 });

    expect(updateMock).not.toHaveBeenCalled();
    expect(logActionMock).not.toHaveBeenCalled();
  });

  it('reports a pending confirmation without activating the row', async () => {
    findByIdMock.mockResolvedValueOnce({
      id: VALID_UUID,
      isActive: false,
      creationTxHash: 'e'.repeat(64),
    });
    txOutcomeMock.mockResolvedValueOnce('pending');

    const response = await LendingController.confirmPoolCreation({
      params: { id: VALID_UUID },
      headers: { 'x-operator-wallet': TEST_WALLET },
    });

    expect(response.status).toBe(202);
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe.skipIf(!process.env.DATABASE_URL)('Lending Integration Tests (DB required)', () => {
  let app: any;
  let testUserId: string;
  let testPoolId: string;
  let testToken: string;

  beforeAll(async () => {
    app = new Elysia().use(errorHandler).use(lendingRoutes);

    // create_pool is stubbed: the integration tests exercise the database and
    // activation path, not the Soroban RPC.
    (stellarService as any).createLendingPool = async () => ({
      txHash: 'f'.repeat(64),
      status: 'success',
    });

    // Create or get a test user via the users route so deposit/borrow can find them
    const { userRepository } = await import('../repositories/UserRepository');
    const user = await userRepository.getOrCreateByWallet(TEST_WALLET);
    testUserId = user.id;

    testToken = jwt.sign(
      { id: testUserId, walletAddress: VALID_STELLAR_ADDRESS },
      process.env.JWT_SECRET || 'super-secret-default-key-for-dev',
    );
  });

  afterAll(async () => {
    // Clean up test data in correct order (FK constraints)
    const { db } = await import('../db');
    const { depositPositions, borrowPositions, lendingPools } = await import('../db/schema');
    const { users } = await import('../db/schema');
    const { eq } = await import('drizzle-orm');

    if (testPoolId) {
      await db.delete(depositPositions).where(eq(depositPositions.poolId, testPoolId));
      await db.delete(borrowPositions).where(eq(borrowPositions.poolId, testPoolId));
      await db.delete(lendingPools).where(eq(lendingPools.id, testPoolId));
    }
    if (testUserId) {
      await db.delete(users).where(eq(users.id, testUserId));
    }
  });

  it('should return paginated pools from database', async () => {
    const response = await app.handle(new Request('http://localhost/lending/pools?page=1&limit=5'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toBeDefined();
    expect(body.pagination).toBeDefined();
    expect(body.pagination.page).toBe(1);
    expect(body.pagination.limit).toBe(5);
    expect(typeof body.pagination.total).toBe('number');
    expect(typeof body.pagination.totalPages).toBe('number');
  });

  it('should return 404 for non-existent pool', async () => {
    const response = await app.handle(new Request(`http://localhost/lending/pools/${VALID_UUID}`));
    expect(response.status).toBe(404);
  });

  it('should create a pool on chain and activate it', async () => {
    const response = await app.handle(
      new Request('http://localhost/lending/pools', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-api-key': 'test-ops-secret',
          'x-operator-wallet': TEST_WALLET,
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({
          name: 'Integration Test Pool',
          asset: 'USDC',
          assetAddress: TEST_CONTRACT_ID,
          collateralFactor: '0.75',
          liquidationThreshold: '0.80',
          liquidationPenalty: '0.05',
          closeFactor: '0.5',
          reserveFactor: 1000,
        }),
      }),
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.id).toBeDefined();
    expect(body.name).toBe('Integration Test Pool');
    expect(body.asset).toBe('USDC');
    expect(body.isActive).toBe(true);
    testPoolId = body.id;
  });

  it('should get pool by ID', async () => {
    const response = await app.handle(new Request(`http://localhost/lending/pools/${testPoolId}`));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.id).toBe(testPoolId);
    expect(body.name).toBe('Integration Test Pool');
  });

  it('should deposit and update pool balance', async () => {
    const response = await app.handle(
      new Request(`http://localhost/lending/pools/${testPoolId}/deposit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testToken}`,
        },
        body: JSON.stringify({ amount: '1000' }),
      }),
    );
    if (response.status !== 200) {
      console.error('LENDING DEPOSIT FAIL:', response.status, await response.text());
    }
    expect(response.status).toBe(200);
    const position = await response.json();
    expect(position.poolId).toBe(testPoolId);
    expect(position.depositorId).toBe(testUserId);
    expect(parseFloat(position.amount)).toBe(1000);

    // Verify pool balance updated
    const poolRes = await app.handle(new Request(`http://localhost/lending/pools/${testPoolId}`));
    const pool = await poolRes.json();
    expect(parseFloat(pool.totalDeposits)).toBe(1000);
    expect(parseFloat(pool.availableLiquidity)).toBe(1000);
  });

  it('should borrow and update pool balance', async () => {
    const response = await app.handle(
      new Request(`http://localhost/lending/pools/${testPoolId}/borrow`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testToken}`,
        },
        body: JSON.stringify({
          borrowAmount: '300',
          collateralAmount: '500',
          collateralAsset: VALID_STELLAR_ADDRESS,
        }),
      }),
    );
    if (response.status !== 200) {
      console.error('LENDING BORROW FAIL:', response.status, await response.text());
    }
    expect(response.status).toBe(200);
    const position = await response.json();
    expect(position.poolId).toBe(testPoolId);
    expect(position.borrowerId).toBe(testUserId);
    expect(parseFloat(position.principal)).toBe(300);
    expect(parseFloat(position.collateralAmount)).toBe(500);

    // Verify pool balance updated
    const poolRes = await app.handle(new Request(`http://localhost/lending/pools/${testPoolId}`));
    const pool = await poolRes.json();
    expect(parseFloat(pool.totalBorrows)).toBe(300);
    expect(parseFloat(pool.availableLiquidity)).toBe(700);
  });

  it('should repay and reduce borrow position', async () => {
    const response = await app.handle(
      new Request(`http://localhost/lending/pools/${testPoolId}/repay`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testToken}`,
        },
        body: JSON.stringify({ amount: '100' }),
      }),
    );
    if (response.status !== 200) {
      console.error('LENDING REPAY FAIL:', response.status, await response.json());
    }
    expect(response.status).toBe(200);
    const position = await response.json();
    expect(parseFloat(position.principal)).toBeCloseTo(200);
    // A partial repayment keeps the whole collateral in the position.
    expect(parseFloat(position.collateralAmount)).toBe(500);

    // Verify pool balance updated
    const poolRes = await app.handle(new Request(`http://localhost/lending/pools/${testPoolId}`));
    const pool = await poolRes.json();
    expect(parseFloat(pool.totalBorrows)).toBeCloseTo(200);
    expect(parseFloat(pool.availableLiquidity)).toBe(800);
  });

  it('should return position summary for a seeded user', async () => {
    const response = await app.handle(
      new Request(`http://localhost/lending/pools/${testPoolId}/user/${TEST_WALLET}/summary`),
    );
    if (response.status !== 200) {
      console.error('LENDING SUMMARY FAIL:', response.status, await response.text());
    }
    expect(response.status).toBe(200);
    const summary = await response.json();
    expect(summary.poolId).toBe(testPoolId);
    expect(summary.userId).toBe(testUserId);
    expect(summary.walletAddress).toBe(TEST_WALLET);
    expect(summary.depositCount).toBeGreaterThan(0);
    expect(summary.borrowCount).toBeGreaterThan(0);
    expect(parseFloat(summary.totalDeposits)).toBeGreaterThan(0);
    expect(parseFloat(summary.totalBorrows)).toBeGreaterThan(0);
    expect(parseFloat(summary.netWorth)).toBeGreaterThan(0);
  });
});
