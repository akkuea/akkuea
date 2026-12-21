import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { Elysia } from 'elysia';
import { Address, Networks, xdr, scValToBigInt } from '@stellar/stellar-sdk';
import { VALID_UUID as PROPERTY_ID } from '@akkuea/shared';
import { propertyRoutes } from '../routes/properties';
import { TokenizationService } from '../services/TokenizationService';
import { StellarService } from '../services/StellarService';
import { logger } from '../services/logger';
import { db } from '../db';
import { properties, users } from '../db/schema';
import {
  propertyRepository,
  TOKENIZATION_PENDING_STALE_MS,
} from '../repositories/PropertyRepository';
import { eq } from 'drizzle-orm';

const OWNER_WALLET = 'GBQ6M5OBU64ATKSRH4OKW2IFQCB5R6Q73F4VMK6KQ37C5G6GQ6FJTYA3';
const ADMIN_WALLET = 'GC3C4X5R7N2X7CII7SPRD4U6ZLKZKAJZDW6N4Q4QAV3FJ7Q3N7GJ5P6L';
const OTHER_WALLET = 'GD6W3QYRU6A5EIRL2BW3Y5BJN2Q4M2Q2TZADWHLFT6RDB7MWYV34JQ4R';
const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const PAYMENT_TOKEN_ID = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const TX_HASH = 'a'.repeat(64);

interface TestProperty {
  id: string;
  ownerId: string;
  verified: boolean;
  tokenAddress: string | null;
  sorobanPropertyId: number | null;
  tokenizationStatus: 'not_started' | 'pending' | 'tokenized' | 'failed';
  tokenizationUpdatedAt: Date | null;
  totalShares: number;
  pricePerShare: string;
  [key: string]: unknown;
}

function makeProperty(overrides: Partial<TestProperty> = {}): TestProperty {
  return {
    id: PROPERTY_ID,
    ownerId: 'owner-id',
    verified: true,
    tokenAddress: null,
    sorobanPropertyId: null,
    tokenizationStatus: 'not_started',
    tokenizationUpdatedAt: null,
    totalShares: 1000,
    pricePerShare: '100.00',
    ...overrides,
  };
}

function makeDependencies(params: {
  property?: TestProperty;
  owner?: Record<string, unknown> | null;
  reserveTokenization?: ReturnType<typeof mock>;
  markTokenizationFailed?: ReturnType<typeof mock>;
  setTokenizationResult?: ReturnType<typeof mock>;
  listPropertyShares?: ReturnType<typeof mock>;
  isPropertyListedOnChain?: ReturnType<typeof mock>;
}) {
  const property = params.property ?? makeProperty();
  const reserveTokenization =
    params.reserveTokenization ??
    mock(async () => ({
      outcome: 'reserved',
      property: { ...property, sorobanPropertyId: 42, tokenizationStatus: 'pending' },
      sorobanPropertyId: 42,
      previousStatus: 'not_started',
      reused: false,
      requiresReconciliation: false,
    }));
  const markTokenizationFailed =
    params.markTokenizationFailed ??
    mock(async () => ({ ...property, tokenizationStatus: 'failed' }));
  const setTokenizationResult =
    params.setTokenizationResult ??
    mock(async (_id: string, data: { tokenAddress: string; sorobanPropertyId: number }) => ({
      ...property,
      tokenAddress: data.tokenAddress,
      sorobanPropertyId: data.sorobanPropertyId,
      tokenizationStatus: 'tokenized',
    }));
  const listPropertyShares =
    params.listPropertyShares ??
    mock(async () => ({
      txHash: TX_HASH,
      contractId: CONTRACT_ID,
    }));
  const isPropertyListedOnChain = params.isPropertyListedOnChain ?? mock(async () => false);

  const dependencies = {
    propertyRepository: {
      findById: mock(async () => property),
      reserveTokenization,
      markTokenizationFailed,
      setTokenizationResult,
    },
    userRepository: {
      findById: mock(async () =>
        params.owner === undefined ? { id: 'owner-id', walletAddress: OWNER_WALLET } : params.owner,
      ),
    },
    stellarService: {
      getMintingConfig: mock(() => ({
        contractId: CONTRACT_ID,
        adminPublicKey: ADMIN_WALLET,
        adminSecret: process.env.STELLAR_ADMIN_SECRET!,
      })),
      assertValidContractId: mock(() => {}),
      listPropertyShares,
      isPropertyListedOnChain,
    },
  };

  return {
    service: new TokenizationService(dependencies as never),
    reserveTokenization,
    markTokenizationFailed,
    setTokenizationResult,
    listPropertyShares,
    isPropertyListedOnChain,
  };
}

describe('TokenizationService', () => {
  beforeEach(() => {
    process.env.REAL_ESTATE_TOKEN_CONTRACT_ID = CONTRACT_ID;
    process.env.PAYMENT_TOKEN_CONTRACT_ID = PAYMENT_TOKEN_ID;
    process.env.STELLAR_ADMIN_PUBLIC_KEY = ADMIN_WALLET;
    process.env.STELLAR_ADMIN_SECRET = 'SBQ6M5OBU64ATKSRH4OKW2IFQCB5R6Q73F4VMK6KQ37C5G6GQ6FJTYA3';
    spyOn(logger, 'info').mockImplementation(() => {});
    spyOn(logger, 'error').mockImplementation(() => {});
  });

  it('tokenizes a verified property and returns tx details', async () => {
    const deps = makeDependencies({});

    const result = await deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET);

    expect(result).toEqual({
      txHash: TX_HASH,
      contractId: CONTRACT_ID,
      sorobanPropertyId: '42',
      tokenAddress: CONTRACT_ID,
      totalShares: 1000,
      owner: OWNER_WALLET,
    });
    expect(deps.listPropertyShares).toHaveBeenCalledTimes(1);
    expect(deps.listPropertyShares.mock.calls[0]?.[0]).toMatchObject({
      sorobanPropertyId: 42,
    });
    expect(deps.isPropertyListedOnChain).not.toHaveBeenCalled();
    expect(deps.setTokenizationResult).toHaveBeenCalledWith(PROPERTY_ID, {
      tokenAddress: CONTRACT_ID,
      sorobanPropertyId: 42,
    });
  });

  it('lists the property for sale instead of minting its supply', async () => {
    const deps = makeDependencies({
      property: makeProperty({ pricePerShare: '125.50' }),
    });

    await deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET);

    expect(deps.listPropertyShares).toHaveBeenCalledTimes(1);
    expect(deps.listPropertyShares.mock.calls[0]?.[0]).toMatchObject({
      contractId: CONTRACT_ID,
      owner: OWNER_WALLET,
      sharesForSale: 1000,
      paymentToken: process.env.PAYMENT_TOKEN_CONTRACT_ID,
      // 125.50 at 7 decimals
      pricePerShareUnits: BigInt('1255000000'),
    });
  });

  it('rejects unverified properties before reserving an on-chain id', async () => {
    const deps = makeDependencies({
      property: makeProperty({ verified: false }),
    });

    await expect(deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET)).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
    expect(deps.reserveTokenization).not.toHaveBeenCalled();
  });

  it('rejects already tokenized properties before reserving', async () => {
    const deps = makeDependencies({
      property: makeProperty({ tokenAddress: CONTRACT_ID, sorobanPropertyId: 42 }),
    });

    await expect(deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT',
    });
    expect(deps.reserveTokenization).not.toHaveBeenCalled();
  });

  it('rejects callers who are neither owner nor admin', async () => {
    const deps = makeDependencies({});

    await expect(deps.service.tokenizeProperty(PROPERTY_ID, OTHER_WALLET)).rejects.toMatchObject({
      statusCode: 403,
      code: 'FORBIDDEN',
    });
    expect(deps.reserveTokenization).not.toHaveBeenCalled();
  });

  it('validates price conversion before reserving an on-chain id', async () => {
    const deps = makeDependencies({
      property: makeProperty({ pricePerShare: 'not-a-number' }),
    });

    await expect(deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET)).rejects.toBeDefined();
    expect(deps.reserveTokenization).not.toHaveBeenCalled();
  });

  it('returns 409 CONFLICT when the reservation reports the property is already tokenized', async () => {
    const reserveTokenization = mock(async () => ({
      outcome: 'already_tokenized',
      property: makeProperty({ tokenAddress: CONTRACT_ID, sorobanPropertyId: 42 }),
    }));
    const deps = makeDependencies({ reserveTokenization });

    await expect(deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT',
    });
    expect(deps.listPropertyShares).not.toHaveBeenCalled();
  });

  it('returns 409 TOKENIZATION_IN_PROGRESS when a concurrent call holds the reservation', async () => {
    const reserveTokenization = mock(async () => ({
      outcome: 'in_progress',
      property: makeProperty({ sorobanPropertyId: 42, tokenizationStatus: 'pending' }),
    }));
    const deps = makeDependencies({ reserveTokenization });

    await expect(deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET)).rejects.toMatchObject({
      statusCode: 409,
      code: 'TOKENIZATION_IN_PROGRESS',
    });
    expect(deps.listPropertyShares).not.toHaveBeenCalled();
  });

  it('submits at most one list_property for concurrent tokenize requests', async () => {
    let status: 'not_started' | 'pending' = 'not_started';
    let allocated = 0;

    let signalSubmissionStarted!: () => void;
    const submissionStarted = new Promise<void>((resolve) => {
      signalSubmissionStarted = resolve;
    });
    let releaseSubmission!: () => void;
    const submissionGate = new Promise<void>((resolve) => {
      releaseSubmission = resolve;
    });

    const reserveTokenization = mock(async () => {
      if (status === 'pending') {
        return {
          outcome: 'in_progress',
          property: makeProperty({ sorobanPropertyId: 42, tokenizationStatus: 'pending' }),
        };
      }
      status = 'pending';
      allocated += 1;
      return {
        outcome: 'reserved',
        property: makeProperty({ sorobanPropertyId: 42, tokenizationStatus: 'pending' }),
        sorobanPropertyId: 42,
        previousStatus: 'not_started',
        reused: false,
        requiresReconciliation: false,
      };
    });
    const listPropertyShares = mock(async () => {
      signalSubmissionStarted();
      await submissionGate;
      return { txHash: TX_HASH, contractId: CONTRACT_ID };
    });
    const deps = makeDependencies({ reserveTokenization, listPropertyShares });

    const firstRequest = deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET);
    await submissionStarted;

    await expect(deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET)).rejects.toMatchObject({
      statusCode: 409,
      code: 'TOKENIZATION_IN_PROGRESS',
    });

    releaseSubmission();
    const result = await firstRequest;

    expect(result.sorobanPropertyId).toBe('42');
    expect(allocated).toBe(1);
    expect(listPropertyShares).toHaveBeenCalledTimes(1);
    expect(deps.setTokenizationResult).toHaveBeenCalledTimes(1);
  });

  it('reconciles an already-listed property on retry without resubmitting list_property', async () => {
    const property = makeProperty({
      sorobanPropertyId: 42,
      tokenizationStatus: 'failed',
    });
    const reserveTokenization = mock(async () => ({
      outcome: 'reserved',
      property: { ...property, tokenizationStatus: 'pending' },
      sorobanPropertyId: 42,
      previousStatus: 'failed',
      reused: true,
      requiresReconciliation: true,
    }));
    const isPropertyListedOnChain = mock(async () => true);
    const deps = makeDependencies({
      property,
      reserveTokenization,
      isPropertyListedOnChain,
    });

    const result = await deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET);

    expect(deps.isPropertyListedOnChain).toHaveBeenCalledWith({
      contractId: CONTRACT_ID,
      sorobanPropertyId: 42,
    });
    expect(deps.listPropertyShares).not.toHaveBeenCalled();
    expect(deps.markTokenizationFailed).not.toHaveBeenCalled();
    expect(deps.setTokenizationResult).toHaveBeenCalledWith(PROPERTY_ID, {
      tokenAddress: CONTRACT_ID,
      sorobanPropertyId: 42,
    });
    expect(result).toEqual({
      txHash: '',
      contractId: CONTRACT_ID,
      sorobanPropertyId: '42',
      tokenAddress: CONTRACT_ID,
      totalShares: 1000,
      owner: OWNER_WALLET,
    });
  });

  it('keeps the reserved id on clean failure and reuses it on retry', async () => {
    let state = makeProperty();
    let allocated = 0;

    const reserveTokenization = mock(async () => {
      if (state.tokenizationStatus === 'tokenized' || state.tokenAddress) {
        return { outcome: 'already_tokenized', property: state };
      }
      if (state.tokenizationStatus === 'pending') {
        return { outcome: 'in_progress', property: state };
      }
      const existingId = state.sorobanPropertyId as number | null;
      if (existingId === null) {
        allocated += 1;
      }
      const sorobanPropertyId = existingId ?? 42;
      const previousStatus = state.tokenizationStatus as 'not_started' | 'failed';
      const reused = existingId !== null;
      state = {
        ...state,
        sorobanPropertyId,
        tokenizationStatus: 'pending',
        tokenizationUpdatedAt: new Date(),
      };
      return {
        outcome: 'reserved',
        property: state,
        sorobanPropertyId,
        previousStatus,
        reused,
        requiresReconciliation: reused,
      };
    });
    const markTokenizationFailed = mock(async () => {
      state = {
        ...state,
        tokenizationStatus: 'failed',
        tokenizationUpdatedAt: new Date(),
      };
      return state;
    });
    const setTokenizationResult = mock(
      async (_id: string, data: { tokenAddress: string; sorobanPropertyId: number }) => {
        state = {
          ...state,
          tokenAddress: data.tokenAddress,
          sorobanPropertyId: data.sorobanPropertyId,
          tokenizationStatus: 'tokenized',
          tokenizationUpdatedAt: new Date(),
        };
        return state;
      },
    );
    let submissionAttempts = 0;
    const listPropertyShares = mock(async (_params: Record<string, unknown>) => {
      submissionAttempts += 1;
      if (submissionAttempts === 1) {
        throw new Error('submission failed');
      }
      return { txHash: TX_HASH, contractId: CONTRACT_ID };
    });
    const isPropertyListedOnChain = mock(async () => false);
    const deps = makeDependencies({
      property: state,
      reserveTokenization,
      markTokenizationFailed,
      setTokenizationResult,
      listPropertyShares,
      isPropertyListedOnChain,
    });

    await expect(deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET)).rejects.toBeDefined();
    expect(state.tokenizationStatus).toBe('failed');
    expect(state.sorobanPropertyId).toBe(42);
    expect(markTokenizationFailed).toHaveBeenCalledTimes(1);
    expect(setTokenizationResult).not.toHaveBeenCalled();

    const result = await deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET);

    expect(allocated).toBe(1);
    expect(submissionAttempts).toBe(2);
    expect(listPropertyShares.mock.calls[0]?.[0]).toMatchObject({ sorobanPropertyId: 42 });
    expect(listPropertyShares.mock.calls[1]?.[0]).toMatchObject({ sorobanPropertyId: 42 });
    expect(isPropertyListedOnChain).toHaveBeenCalledWith({
      contractId: CONTRACT_ID,
      sorobanPropertyId: 42,
    });
    expect(result.sorobanPropertyId).toBe('42');
    expect(result.txHash).toBe(TX_HASH);
    expect(state.tokenizationStatus).toBe('tokenized');
    expect(state.sorobanPropertyId).toBe(42);
  });

  it('does not persist a successful tokenization when Soroban submission fails', async () => {
    const setTokenizationResult = mock(async () => undefined);
    const markTokenizationFailed = mock(async () => makeProperty({ tokenizationStatus: 'failed' }));
    const deps = makeDependencies({
      markTokenizationFailed,
      setTokenizationResult,
      listPropertyShares: mock(async () => {
        throw new Error('submission failed');
      }),
    });

    await expect(deps.service.tokenizeProperty(PROPERTY_ID, OWNER_WALLET)).rejects.toBeDefined();
    expect(markTokenizationFailed).toHaveBeenCalledWith(PROPERTY_ID);
    expect(setTokenizationResult).not.toHaveBeenCalled();
  });
});

describe('StellarService.isPropertyListedOnChain', () => {
  it('reads the persistent StorageKey::Property ledger entry for the reserved id', async () => {
    const getLedgerEntries = mock(async (_key: unknown) => ({ entries: [{}] }));
    const service = new StellarService(undefined, Networks.TESTNET, {
      getLedgerEntries,
    } as never);

    const listed = await service.isPropertyListedOnChain({
      contractId: CONTRACT_ID,
      sorobanPropertyId: 42,
    });

    expect(listed).toBe(true);
    expect(getLedgerEntries).toHaveBeenCalledTimes(1);

    const ledgerKey = getLedgerEntries.mock.calls[0]?.[0] as unknown as xdr.LedgerKey;
    expect(ledgerKey.type).toBe('contractData');
    if (ledgerKey.type !== 'contractData') {
      throw new Error('Expected a contract data ledger key');
    }
    const contractData = ledgerKey.contractData;
    expect(Address.fromScAddress(contractData.contract).toString()).toBe(CONTRACT_ID);
    expect(contractData.durability).toBe(xdr.ContractDataDurability.persistent);

    const key = contractData.key;
    expect(key.type).toBe('scvVec');
    const keyParts = (key as unknown as { vec?: xdr.ScVal[] }).vec ?? [];
    const [variant, propertyId] = keyParts;
    expect(variant?.type).toBe('scvSymbol');
    expect(String((variant as unknown as { sym: { toString(): string } }).sym)).toBe('Property');
    expect(scValToBigInt(propertyId!)).toBe(42n);
  });

  it('returns false when the contract data entry does not exist', async () => {
    const service = new StellarService(undefined, Networks.TESTNET, {
      getLedgerEntries: mock(async () => ({ entries: [] })),
    } as never);

    await expect(
      service.isPropertyListedOnChain({
        contractId: CONTRACT_ID,
        sorobanPropertyId: 42,
      }),
    ).resolves.toBe(false);
  });

  it('fails closed when the RPC cannot be queried', async () => {
    const service = new StellarService(undefined, Networks.TESTNET, {
      getLedgerEntries: mock(async () => {
        throw new Error('RPC unavailable');
      }),
    } as never);

    await expect(
      service.isPropertyListedOnChain({
        contractId: CONTRACT_ID,
        sorobanPropertyId: 42,
      }),
    ).rejects.toMatchObject({
      statusCode: 500,
      code: 'INTERNAL_ERROR',
    });
  });
});

const skipIfNoDatabase = !process.env.DATABASE_URL;

describe.skipIf(skipIfNoDatabase)('PropertyRepository tokenization reservation', () => {
  const cleanupPropertyIds: string[] = [];
  const cleanupUserIds: string[] = [];

  async function createProperty() {
    const wallet = `G${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`.slice(0, 56);
    const [user] = await db.insert(users).values({ walletAddress: wallet }).returning();
    if (!user) {
      throw new Error('Failed to create test user');
    }
    cleanupUserIds.push(user.id);

    const [property] = await db
      .insert(properties)
      .values({
        ownerId: user.id,
        name: 'Tokenization reservation test',
        description: 'Integration test property',
        propertyType: 'residential',
        location: { address: '1 Main', city: 'Miami', country: 'US' },
        totalValue: '1000.00',
        totalShares: 100,
        availableShares: 100,
        pricePerShare: '10.00',
        images: ['https://example.com/image.jpg'],
        verified: true,
      })
      .returning();
    if (!property) {
      throw new Error('Failed to create test property');
    }
    cleanupPropertyIds.push(property.id);
    return property;
  }

  it('allocates one id for concurrent reservations and serializes the second caller', async () => {
    const property = await createProperty();

    const results = await Promise.all([
      propertyRepository.reserveTokenization(property.id),
      propertyRepository.reserveTokenization(property.id),
    ]);

    const reserved = results.filter((r) => r.outcome === 'reserved');
    const inProgress = results.filter((r) => r.outcome === 'in_progress');
    expect(reserved).toHaveLength(1);
    expect(inProgress).toHaveLength(1);

    const reservation = reserved[0];
    if (!reservation || reservation.outcome !== 'reserved') {
      throw new Error('Expected a reservation');
    }

    const stored = await propertyRepository.findById(property.id);
    expect(stored?.sorobanPropertyId).toBe(reservation.sorobanPropertyId);
    expect(stored?.tokenizationStatus).toBe('pending');
    expect(stored?.tokenizationUpdatedAt).toBeInstanceOf(Date);

    const followUp = await propertyRepository.reserveTokenization(property.id);
    expect(followUp.outcome).toBe('in_progress');
  });

  it('reuses the same id after a failed attempt and requests reconciliation', async () => {
    const property = await createProperty();

    const first = await propertyRepository.reserveTokenization(property.id);
    if (first.outcome !== 'reserved') {
      throw new Error('Expected a reservation');
    }

    const failed = await propertyRepository.markTokenizationFailed(property.id);
    expect(failed?.tokenizationStatus).toBe('failed');
    expect(failed?.sorobanPropertyId).toBe(first.sorobanPropertyId);

    const retry = await propertyRepository.reserveTokenization(property.id);
    if (retry.outcome !== 'reserved') {
      throw new Error('Expected a retry reservation');
    }
    expect(retry.sorobanPropertyId).toBe(first.sorobanPropertyId);
    expect(retry.reused).toBe(true);
    expect(retry.requiresReconciliation).toBe(true);
    expect(retry.previousStatus).toBe('failed');
  });

  it('reclaims a stale pending lock with the same reserved id', async () => {
    const property = await createProperty();

    const first = await propertyRepository.reserveTokenization(property.id);
    if (first.outcome !== 'reserved') {
      throw new Error('Expected a reservation');
    }

    await db
      .update(properties)
      .set({ tokenizationUpdatedAt: new Date(Date.now() - TOKENIZATION_PENDING_STALE_MS - 1000) })
      .where(eq(properties.id, property.id));

    const reclaimed = await propertyRepository.reserveTokenization(property.id);
    if (reclaimed.outcome !== 'reserved') {
      throw new Error('Expected a reclaimed reservation');
    }
    expect(reclaimed.sorobanPropertyId).toBe(first.sorobanPropertyId);
    expect(reclaimed.reused).toBe(true);
    expect(reclaimed.requiresReconciliation).toBe(true);
    expect(reclaimed.previousStatus).toBe('pending');
  });

  it('marks a property tokenized and rejects further reservations', async () => {
    const property = await createProperty();

    const reserved = await propertyRepository.reserveTokenization(property.id);
    if (reserved.outcome !== 'reserved') {
      throw new Error('Expected a reservation');
    }

    const updated = await propertyRepository.setTokenizationResult(property.id, {
      tokenAddress: CONTRACT_ID,
      sorobanPropertyId: reserved.sorobanPropertyId,
    });
    expect(updated?.tokenizationStatus).toBe('tokenized');
    expect(updated?.tokenAddress).toBe(CONTRACT_ID);
    expect(updated?.sorobanPropertyId).toBe(reserved.sorobanPropertyId);

    const again = await propertyRepository.reserveTokenization(property.id);
    expect(again.outcome).toBe('already_tokenized');
  });

  it('refuses to overwrite a property reserved with a different on-chain id', async () => {
    const property = await createProperty();

    const reserved = await propertyRepository.reserveTokenization(property.id);
    if (reserved.outcome !== 'reserved') {
      throw new Error('Expected a reservation');
    }

    const mismatch = await propertyRepository.setTokenizationResult(property.id, {
      tokenAddress: CONTRACT_ID,
      sorobanPropertyId: reserved.sorobanPropertyId + 1,
    });
    expect(mismatch?.sorobanPropertyId).toBe(reserved.sorobanPropertyId);
    expect(mismatch?.tokenizationStatus).toBe('pending');

    const stored = await propertyRepository.findById(property.id);
    expect(stored?.tokenizationStatus).toBe('pending');
    expect(stored?.sorobanPropertyId).toBe(reserved.sorobanPropertyId);
  });

  afterEach(async () => {
    while (cleanupPropertyIds.length > 0) {
      const id = cleanupPropertyIds.pop();
      if (id) {
        await db.delete(properties).where(eq(properties.id, id));
      }
    }
    while (cleanupUserIds.length > 0) {
      const id = cleanupUserIds.pop();
      if (id) {
        await db.delete(users).where(eq(users.id, id));
      }
    }
  });
});

describe('POST /properties/:id/tokenize', () => {
  it('returns 401 when Authorization header is missing', async () => {
    const app = new Elysia().use(propertyRoutes);

    const response = await app.handle(
      new Request(`http://localhost/properties/${PROPERTY_ID}/tokenize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('UNAUTHORIZED');
  });

  it('runs the idempotency middleware on the tokenize route', async () => {
    const app = new Elysia().use(propertyRoutes);

    const response = await app.handle(
      new Request(`http://localhost/properties/${PROPERTY_ID}/tokenize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'k'.repeat(199),
        },
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('IDEMPOTENCY_KEY_TOO_LONG');
  });
});
