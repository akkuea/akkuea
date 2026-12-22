/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Chain-confirmed lending liquidation reconciliation tests.
 *
 * Covers:
 *  - StellarService.verifyLiquidationTransaction & simulateGetPool against fake
 *    Soroban RPC responses with real XDR envelopes, events, and return values.
 *  - Partial liquidation BigInt debt-reduction math (interest first, then principal).
 *  - LendingController.liquidate & linkContractPool unit tests (no database required).
 *  - LendingRepository.reconcileLiquidation & linkContractPool integration tests
 *    against PostgreSQL when DATABASE_URL is configured (e.g. CI).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import {
  Account,
  Contract,
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc as SorobanRpc,
  xdr,
} from '@stellar/stellar-sdk';
import { eq } from 'drizzle-orm';
import { LendingController } from '../controllers/LendingController';
import {
  baseUnitsToDecimalString,
  computePartialLiquidation,
  decimalStringToBaseUnits,
  lendingRepository,
} from '../repositories/LendingRepository';
import { userRepository } from '../repositories/UserRepository';
import { stellarService, StellarService } from '../services/StellarService';
import { cacheService } from '../services/CacheService';
import { NotificationService } from '../services/NotificationService';
import { db } from '../db';
import { borrowPositions, lendingPools, transactions, users } from '../db/schema';

const NETWORK_PASSPHRASE = Networks.TESTNET;
const CONTRACT_ID = 'CBFQV2RY5VHVFU3HT2I72FLXWY5YNZC37LWJSOZQCX45B76NBO4YZHM4';
const OTHER_CONTRACT_ID = 'CBFOZBCYMIDIZLNHT6ANMBU6LSGC6REM6Z5M4ST35E5T5FDWWZAWZLTX';
const ASSET_ADDRESS = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const OTHER_ASSET_ADDRESS = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const POOL_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_POOL_ID = '22222222-2222-4222-8222-222222222222';
const LEGACY_CONTRACT_POOL_ID = 'legacy-usdc-pool-v1';
const BORROWER_ID = '33333333-3333-4333-8333-333333333333';
const LIQUIDATOR_API_KEY = 'test-liquidator-key';
const ADMIN_PUBLIC_KEY = Keypair.random().publicKey();
const BORROWER_WALLET = Keypair.random().publicKey();
const OTHER_BORROWER_WALLET = Keypair.random().publicKey();
const LIQUIDATOR_WALLET = Keypair.random().publicKey();
const TX_HASH = 'a'.repeat(64);

function decodeContractId(contractId: string): xdr.ContractId {
  return new xdr.ContractId(Uint8Array.from(StrKey.decodeContract(contractId)));
}

function buildLiquidateEnvelope(params: {
  contractId: string;
  functionName: string;
  liquidator?: string;
  poolId: string;
  borrower: string;
  debtToCover: bigint;
}): xdr.TransactionEnvelope {
  const contract = new Contract(params.contractId);
  const liquidator = params.liquidator ?? LIQUIDATOR_WALLET;
  const account = new Account(liquidator, '0');
  const transaction = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        params.functionName,
        nativeToScVal(liquidator, { type: 'address' }),
        nativeToScVal(params.poolId, { type: 'string' }),
        nativeToScVal(params.borrower, { type: 'address' }),
        nativeToScVal(params.debtToCover, { type: 'i128' }),
      ) as unknown as xdr.Operation,
    )
    .setTimeout(0)
    .build();

  return xdr.TransactionEnvelope.fromXDR(transaction.toXDR(), 'base64');
}

function buildLiquidationEvent(
  params: {
    contractId?: string;
    poolId?: string;
    borrower?: string;
    liquidator?: string;
    debtRepaid?: bigint;
    collateralSeized?: bigint;
    penalty?: bigint;
    topicName?: string;
  } = {},
): xdr.ContractEvent {
  const data = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('borrower'),
      val: nativeToScVal(params.borrower ?? BORROWER_WALLET, { type: 'address' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('collateral_seized'),
      val: nativeToScVal(params.collateralSeized ?? 60_0000000n, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('debt_repaid'),
      val: nativeToScVal(params.debtRepaid ?? 50_0000000n, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('liquidator'),
      val: nativeToScVal(params.liquidator ?? LIQUIDATOR_WALLET, { type: 'address' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('penalty'),
      val: nativeToScVal(params.penalty ?? 2_5000000n, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('pool_id'),
      val: nativeToScVal(params.poolId ?? POOL_ID, { type: 'string' }),
    }),
  ]);

  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: decodeContractId(params.contractId ?? CONTRACT_ID),
    type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(
      new xdr.ContractEventV0({
        topics: [xdr.ScVal.scvSymbol(params.topicName ?? 'liquidation')],
        data,
      }),
    ),
  });
}

function buildBadDebtEvent(
  params: {
    contractId?: string;
    poolId?: string;
    borrower?: string;
    amount?: bigint;
    coveredByReserves?: bigint;
    socialized?: bigint;
  } = {},
): xdr.ContractEvent {
  const data = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('amount'),
      val: nativeToScVal(params.amount ?? 30_0000000n, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('borrower'),
      val: nativeToScVal(params.borrower ?? BORROWER_WALLET, { type: 'address' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('covered_by_reserves'),
      val: nativeToScVal(params.coveredByReserves ?? 10_0000000n, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('pool_id'),
      val: nativeToScVal(params.poolId ?? POOL_ID, { type: 'string' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('socialized'),
      val: nativeToScVal(params.socialized ?? 20_0000000n, { type: 'i128' }),
    }),
  ]);

  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: decodeContractId(params.contractId ?? CONTRACT_ID),
    type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(
      new xdr.ContractEventV0({
        topics: [xdr.ScVal.scvSymbol('bad_debt')],
        data,
      }),
    ),
  });
}

function buildBorrowPositionVal(params: {
  principal: bigint;
  accruedInterest: bigint;
  collateralAmount: bigint;
}): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('accrued_interest'),
      val: nativeToScVal(params.accruedInterest, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('collateral_amount'),
      val: nativeToScVal(params.collateralAmount, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('principal'),
      val: nativeToScVal(params.principal, { type: 'i128' }),
    }),
  ]);
}

function metaWithReturnAndEvents(
  returnValue: xdr.ScVal,
  events: xdr.ContractEvent[] = [],
): xdr.TransactionMeta {
  return xdr.TransactionMeta.v3(
    new xdr.TransactionMetaV3({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMeta({
        ext: xdr.SorobanTransactionMetaExt.v0(),
        events,
        returnValue,
        diagnosticEvents: [],
      }),
    }),
  );
}

function fakeTxResponse(
  overrides: {
    status?: string;
    feeBump?: boolean;
    envelopeXdr?: xdr.TransactionEnvelope;
    contractEventsXdr?: xdr.ContractEvent[][];
    resultMetaXdr?: xdr.TransactionMeta;
  } = {},
) {
  return {
    status: overrides.status ?? 'SUCCESS',
    txHash: TX_HASH,
    latestLedger: 100,
    latestLedgerCloseTime: 1,
    oldestLedger: 1,
    oldestLedgerCloseTime: 1,
    ledger: 99,
    createdAt: 1,
    applicationOrder: 1,
    feeBump: overrides.feeBump ?? false,
    envelopeXdr:
      overrides.envelopeXdr ??
      buildLiquidateEnvelope({
        contractId: CONTRACT_ID,
        functionName: 'liquidate',
        poolId: POOL_ID,
        borrower: BORROWER_WALLET,
        debtToCover: 50_0000000n,
      }),
    resultMetaXdr:
      overrides.resultMetaXdr ??
      metaWithReturnAndEvents(
        buildBorrowPositionVal({
          principal: 60_0000000n,
          accruedInterest: 0n,
          collateralAmount: 140_0000000n,
        }),
      ),
    events: { contractEventsXdr: overrides.contractEventsXdr ?? [] },
  } as unknown as Awaited<ReturnType<SorobanRpc.Server['getTransaction']>>;
}

function makeRpcService(response: unknown, simulateResponse?: unknown): StellarService {
  const fakeRpc = {
    getTransaction: async () => response,
    getAccount: async () => new Account(ADMIN_PUBLIC_KEY, '1'),
    simulateTransaction: async () => simulateResponse,
  } as unknown as InstanceType<typeof SorobanRpc.Server>;
  return new StellarService(undefined, NETWORK_PASSPHRASE, fakeRpc);
}

describe('StellarService.verifyLiquidationTransaction', () => {
  it('verifies a successful liquidation and decodes event, return position, and bad_debt', async () => {
    const service = makeRpcService(
      fakeTxResponse({
        contractEventsXdr: [[buildLiquidationEvent(), buildBadDebtEvent()]],
        resultMetaXdr: metaWithReturnAndEvents(
          buildBorrowPositionVal({
            principal: 0n,
            accruedInterest: 0n,
            collateralAmount: 0n,
          }),
        ),
      }),
    );

    const verified = await service.verifyLiquidationTransaction(
      TX_HASH,
      CONTRACT_ID,
      POOL_ID,
      BORROWER_WALLET,
    );

    expect(verified.txHash).toBe(TX_HASH);
    expect(verified.contractId).toBe(CONTRACT_ID);
    expect(verified.functionName).toBe('liquidate');
    expect(verified.liquidation).toEqual({
      poolId: POOL_ID,
      borrower: BORROWER_WALLET,
      liquidator: LIQUIDATOR_WALLET,
      debtRepaid: 50_0000000n,
      collateralSeized: 60_0000000n,
      penalty: 2_5000000n,
    });
    expect(verified.returnedPosition).toEqual({
      principal: 0n,
      accruedInterest: 0n,
      collateralAmount: 0n,
    });
    expect(verified.badDebt).toEqual({
      poolId: POOL_ID,
      borrower: BORROWER_WALLET,
      amount: 30_0000000n,
      coveredByReserves: 10_0000000n,
      socialized: 20_0000000n,
    });
  });

  it('reads events from resultMetaXdr when RPC omits events', async () => {
    const service = makeRpcService(
      fakeTxResponse({
        contractEventsXdr: [],
        resultMetaXdr: metaWithReturnAndEvents(
          buildBorrowPositionVal({
            principal: 50_0000000n,
            accruedInterest: 0n,
            collateralAmount: 100_0000000n,
          }),
          [buildLiquidationEvent()],
        ),
      }),
    );

    const verified = await service.verifyLiquidationTransaction(
      TX_HASH,
      CONTRACT_ID,
      POOL_ID,
      BORROWER_WALLET,
    );
    expect(verified.liquidation.debtRepaid).toBe(50_0000000n);
  });

  it('ignores bad_debt events for a different pool or borrower', async () => {
    const service = makeRpcService(
      fakeTxResponse({
        contractEventsXdr: [
          [
            buildLiquidationEvent(),
            buildBadDebtEvent({ poolId: OTHER_POOL_ID }),
            buildBadDebtEvent({ borrower: OTHER_BORROWER_WALLET }),
          ],
        ],
      }),
    );

    const verified = await service.verifyLiquidationTransaction(
      TX_HASH,
      CONTRACT_ID,
      POOL_ID,
      BORROWER_WALLET,
    );
    expect(verified.badDebt).toBeNull();
  });

  it('rejects a failed transaction', async () => {
    const service = makeRpcService(fakeTxResponse({ status: 'FAILED' }));
    await expect(
      service.verifyLiquidationTransaction(TX_HASH, CONTRACT_ID, POOL_ID, BORROWER_WALLET),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('rejects a transaction to a different contract', async () => {
    const service = makeRpcService(
      fakeTxResponse({
        envelopeXdr: buildLiquidateEnvelope({
          contractId: OTHER_CONTRACT_ID,
          functionName: 'liquidate',
          poolId: POOL_ID,
          borrower: BORROWER_WALLET,
          debtToCover: 50_0000000n,
        }),
        contractEventsXdr: [[buildLiquidationEvent()]],
      }),
    );

    await expect(
      service.verifyLiquidationTransaction(TX_HASH, CONTRACT_ID, POOL_ID, BORROWER_WALLET),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('rejects a transaction calling a different function', async () => {
    const service = makeRpcService(
      fakeTxResponse({
        envelopeXdr: buildLiquidateEnvelope({
          contractId: CONTRACT_ID,
          functionName: 'repay',
          poolId: POOL_ID,
          borrower: BORROWER_WALLET,
          debtToCover: 50_0000000n,
        }),
        contractEventsXdr: [[buildLiquidationEvent()]],
      }),
    );

    await expect(
      service.verifyLiquidationTransaction(TX_HASH, CONTRACT_ID, POOL_ID, BORROWER_WALLET),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('rejects a Liquidation event for another pool (exact string match)', async () => {
    const service = makeRpcService(
      fakeTxResponse({
        contractEventsXdr: [[buildLiquidationEvent({ poolId: OTHER_POOL_ID })]],
      }),
    );

    await expect(
      service.verifyLiquidationTransaction(TX_HASH, CONTRACT_ID, POOL_ID, BORROWER_WALLET),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('rejects a Liquidation event for another borrower (exact string match)', async () => {
    const service = makeRpcService(
      fakeTxResponse({
        contractEventsXdr: [[buildLiquidationEvent({ borrower: OTHER_BORROWER_WALLET })]],
      }),
    );

    await expect(
      service.verifyLiquidationTransaction(TX_HASH, CONTRACT_ID, POOL_ID, BORROWER_WALLET),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('rejects a transaction with no Liquidation event', async () => {
    const service = makeRpcService(fakeTxResponse({ contractEventsXdr: [[]] }));
    await expect(
      service.verifyLiquidationTransaction(TX_HASH, CONTRACT_ID, POOL_ID, BORROWER_WALLET),
    ).rejects.toMatchObject({ statusCode: 422 });
  });
});

describe('StellarService.simulateGetPool', () => {
  const originalAdmin = process.env.STELLAR_ADMIN_PUBLIC_KEY;

  beforeEach(() => {
    process.env.STELLAR_ADMIN_PUBLIC_KEY = ADMIN_PUBLIC_KEY;
  });

  afterEach(() => {
    if (originalAdmin === undefined) {
      delete process.env.STELLAR_ADMIN_PUBLIC_KEY;
    } else {
      process.env.STELLAR_ADMIN_PUBLIC_KEY = originalAdmin;
    }
  });

  it('returns the pool assetAddress when simulation succeeds', async () => {
    const service = makeRpcService(
      {},
      {
        result: {
          retval: xdr.ScVal.scvMap([
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol('asset_address'),
              val: nativeToScVal(ASSET_ADDRESS, { type: 'address' }),
            }),
          ]),
        },
      },
    );

    const pool = await service.simulateGetPool(CONTRACT_ID, LEGACY_CONTRACT_POOL_ID);
    expect(pool).toEqual({ assetAddress: ASSET_ADDRESS });
  });

  it('returns null when simulation errors or returns void', async () => {
    const errorService = makeRpcService({}, { error: 'pool not found' });
    expect(await errorService.simulateGetPool(CONTRACT_ID, LEGACY_CONTRACT_POOL_ID)).toBeNull();

    const voidService = makeRpcService({}, { result: { retval: xdr.ScVal.scvVoid() } });
    expect(await voidService.simulateGetPool(CONTRACT_ID, LEGACY_CONTRACT_POOL_ID)).toBeNull();
  });
});

describe('computePartialLiquidation & decimal helpers', () => {
  it('applies debtRepaid once (interest first, then principal) when debtRepaid < dbPrincipal with non-zero accrued interest', () => {
    // Review example: principal 100, interest 10, repaid 50 -> remaining debt 60 (interest 0, principal 60)
    const result = computePartialLiquidation({
      dbPrincipal: 100_0000000n,
      dbAccruedInterest: 10_0000000n,
      dbCollateral: 200_0000000n,
      debtRepaid: 50_0000000n,
      collateralSeized: 60_0000000n,
    });

    expect(result.newAccruedInterest).toBe(0n);
    expect(result.newPrincipal).toBe(60_0000000n);
    expect(result.newPrincipal + result.newAccruedInterest).toBe(60_0000000n);
    expect(result.newCollateral).toBe(140_0000000n);
    expect(result.debtRemoved).toBe(50_0000000n);
    expect(result.reconciled).toBe(false);
  });

  it('leaves principal untouched when debtRepaid is smaller than accrued interest', () => {
    const result = computePartialLiquidation({
      dbPrincipal: 100_0000000n,
      dbAccruedInterest: 10_0000000n,
      dbCollateral: 200_0000000n,
      debtRepaid: 4_0000000n,
      collateralSeized: 5_0000000n,
    });

    expect(result.newAccruedInterest).toBe(6_0000000n);
    expect(result.newPrincipal).toBe(100_0000000n);
    expect(result.debtRemoved).toBe(4_0000000n);
    expect(result.reconciled).toBe(false);
  });

  it('clamps debt at zero and sets reconciled when debtRepaid > dbTotalDebt', () => {
    const result = computePartialLiquidation({
      dbPrincipal: 100_0000000n,
      dbAccruedInterest: 10_0000000n,
      dbCollateral: 200_0000000n,
      debtRepaid: 120_0000000n,
      collateralSeized: 50_0000000n,
    });

    expect(result.newAccruedInterest).toBe(0n);
    expect(result.newPrincipal).toBe(0n);
    expect(result.newCollateral).toBe(150_0000000n);
    expect(result.debtRemoved).toBe(110_0000000n);
    expect(result.reconciled).toBe(true);
  });

  it('clamps collateral at zero and sets reconciled when collateralSeized > dbCollateral', () => {
    const result = computePartialLiquidation({
      dbPrincipal: 100_0000000n,
      dbAccruedInterest: 10_0000000n,
      dbCollateral: 50_0000000n,
      debtRepaid: 30_0000000n,
      collateralSeized: 60_0000000n,
    });

    expect(result.newAccruedInterest).toBe(0n);
    expect(result.newPrincipal).toBe(80_0000000n);
    expect(result.newCollateral).toBe(0n);
    expect(result.reconciled).toBe(true);
  });

  it('converts between base units and decimal strings without floating point', () => {
    expect(baseUnitsToDecimalString(123_4567890n, 7)).toBe('123.4567890');
    expect(decimalStringToBaseUnits('123.4567890', 7)).toBe(123_4567890n);
    expect(decimalStringToBaseUnits('50', 7)).toBe(50_0000000n);
  });
});

describe('LendingController.liquidate and linkContractPool', () => {
  const originalEnv = {
    liquidatorKey: process.env.LIQUIDATOR_API_KEY,
    defiContract: process.env.DEFI_RWA_CONTRACT_ID,
  };
  const original = {
    findPoolById: lendingRepository.findById,
    findByContractPoolId: lendingRepository.findByContractPoolId,
    reconcileLiquidation: lendingRepository.reconcileLiquidation,
    linkContractPool: lendingRepository.linkContractPool,
    findUserById: userRepository.findById,
    verifyLiquidationTransaction: stellarService.verifyLiquidationTransaction,
    simulateGetPool: stellarService.simulateGetPool,
    invalidate: cacheService.invalidate,
    notifyLiquidationExecuted: NotificationService.prototype.notifyLiquidationExecuted,
  };

  let findPoolByIdMock: ReturnType<typeof mock>;
  let findByContractPoolIdMock: ReturnType<typeof mock>;
  let reconcileMock: ReturnType<typeof mock>;
  let linkPoolMock: ReturnType<typeof mock>;
  let findUserByIdMock: ReturnType<typeof mock>;
  let verifyMock: ReturnType<typeof mock>;
  let simulateGetPoolMock: ReturnType<typeof mock>;
  let invalidateMock: ReturnType<typeof mock>;
  let notifyMock: ReturnType<typeof mock>;

  const basePool = {
    id: POOL_ID,
    name: 'USDC Pool',
    asset: 'USDC',
    assetAddress: ASSET_ADDRESS,
    contractPoolId: null as string | null,
    totalDeposits: '1000.0000000',
    totalBorrows: '500.0000000',
    availableLiquidity: '500.0000000',
  };

  const baseVerified = {
    txHash: TX_HASH,
    sourceAccount: LIQUIDATOR_WALLET,
    contractId: CONTRACT_ID,
    functionName: 'liquidate',
    call: {
      liquidator: LIQUIDATOR_WALLET,
      poolId: POOL_ID,
      borrower: BORROWER_WALLET,
      debtToCover: 50_0000000n,
    },
    liquidation: {
      poolId: POOL_ID,
      borrower: BORROWER_WALLET,
      liquidator: LIQUIDATOR_WALLET,
      debtRepaid: 50_0000000n,
      collateralSeized: 60_0000000n,
      penalty: 2_5000000n,
    },
    returnedPosition: {
      principal: 60_0000000n,
      accruedInterest: 0n,
      collateralAmount: 140_0000000n,
    },
    badDebt: null,
  };

  beforeEach(() => {
    process.env.LIQUIDATOR_API_KEY = LIQUIDATOR_API_KEY;
    process.env.DEFI_RWA_CONTRACT_ID = CONTRACT_ID;

    findPoolByIdMock = mock(async () => ({ ...basePool }));
    findByContractPoolIdMock = mock(async () => undefined);
    reconcileMock = mock(async (input: any) => ({
      txHash: input.txHash,
      poolId: input.poolId,
      borrowerId: input.borrowerId,
      closed:
        input.returnedPosition.principal === 0n && input.returnedPosition.collateralAmount === 0n,
      reconciled: false,
      unmatched: false,
      debtRepaid: baseUnitsToDecimalString(input.debtRepaid, input.decimals),
      collateralSeized: baseUnitsToDecimalString(input.collateralSeized, input.decimals),
      ...(input.badDebt ? { badDebt: input.badDebt } : {}),
      applied: true,
    }));
    linkPoolMock = mock(async (_id: string, contractPoolId: string) => ({
      status: 'updated' as const,
      pool: { ...basePool, contractPoolId },
    }));
    findUserByIdMock = mock(async () => ({ id: BORROWER_ID, walletAddress: BORROWER_WALLET }));
    verifyMock = mock(async () => ({ ...baseVerified }));
    simulateGetPoolMock = mock(async () => ({ assetAddress: ASSET_ADDRESS }));
    invalidateMock = mock(async () => undefined);
    notifyMock = mock(async () => ({ id: 'notif-1' }));

    (lendingRepository as any).findById = findPoolByIdMock;
    (lendingRepository as any).findByContractPoolId = findByContractPoolIdMock;
    (lendingRepository as any).reconcileLiquidation = reconcileMock;
    (lendingRepository as any).linkContractPool = linkPoolMock;
    (userRepository as any).findById = findUserByIdMock;
    (stellarService as any).verifyLiquidationTransaction = verifyMock;
    (stellarService as any).simulateGetPool = simulateGetPoolMock;
    (cacheService as any).invalidate = invalidateMock;
    NotificationService.prototype.notifyLiquidationExecuted = notifyMock as any;
  });

  afterAll(() => {
    if (originalEnv.liquidatorKey === undefined) {
      delete process.env.LIQUIDATOR_API_KEY;
    } else {
      process.env.LIQUIDATOR_API_KEY = originalEnv.liquidatorKey;
    }
    if (originalEnv.defiContract === undefined) {
      delete process.env.DEFI_RWA_CONTRACT_ID;
    } else {
      process.env.DEFI_RWA_CONTRACT_ID = originalEnv.defiContract;
    }

    (lendingRepository as any).findById = original.findPoolById;
    (lendingRepository as any).findByContractPoolId = original.findByContractPoolId;
    (lendingRepository as any).reconcileLiquidation = original.reconcileLiquidation;
    (lendingRepository as any).linkContractPool = original.linkContractPool;
    (userRepository as any).findById = original.findUserById;
    (stellarService as any).verifyLiquidationTransaction = original.verifyLiquidationTransaction;
    (stellarService as any).simulateGetPool = original.simulateGetPool;
    (cacheService as any).invalidate = original.invalidate;
    NotificationService.prototype.notifyLiquidationExecuted = original.notifyLiquidationExecuted;
  });

  const authHeaders = { 'x-api-key': LIQUIDATOR_API_KEY };

  it('returns 403 without valid liquidator key', async () => {
    await expect(
      LendingController.liquidate({
        params: { id: POOL_ID, borrowerId: BORROWER_ID },
        body: { txHash: TX_HASH },
        headers: {},
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(reconcileMock).not.toHaveBeenCalled();
  });

  it('returns 400 for an invalid txHash format', async () => {
    await expect(
      LendingController.liquidate({
        params: { id: POOL_ID, borrowerId: BORROWER_ID },
        body: { txHash: 'not-a-hex-hash' },
        headers: authHeaders,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('handles full close without setting reconciled', async () => {
    verifyMock.mockResolvedValueOnce({
      ...baseVerified,
      returnedPosition: { principal: 0n, accruedInterest: 0n, collateralAmount: 0n },
    });

    const response = await LendingController.liquidate({
      params: { id: POOL_ID, borrowerId: BORROWER_ID },
      body: { txHash: TX_HASH },
      headers: authHeaders,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, any>;
    expect(body.closed).toBe(true);
    expect(body.reconciled).toBeUndefined();
    expect(invalidateMock).toHaveBeenCalledTimes(1);
    expect(notifyMock).toHaveBeenCalledWith(
      BORROWER_ID,
      `${POOL_ID}-${BORROWER_ID}`,
      50,
      60,
      'IN_APP',
    );
  });

  it('uses pool.contractPoolId when verifying a linked legacy pool', async () => {
    findPoolByIdMock.mockResolvedValueOnce({
      ...basePool,
      contractPoolId: LEGACY_CONTRACT_POOL_ID,
    });

    const response = await LendingController.liquidate({
      params: { id: POOL_ID, borrowerId: BORROWER_ID },
      body: { txHash: TX_HASH },
      headers: authHeaders,
    });

    expect(response.status).toBe(200);
    expect(verifyMock).toHaveBeenCalledWith(
      TX_HASH,
      CONTRACT_ID,
      LEGACY_CONTRACT_POOL_ID,
      BORROWER_WALLET,
    );
  });

  it('passes bad_debt metadata through on full close with write-off', async () => {
    verifyMock.mockResolvedValueOnce({
      ...baseVerified,
      returnedPosition: { principal: 0n, accruedInterest: 0n, collateralAmount: 0n },
      badDebt: {
        poolId: POOL_ID,
        borrower: BORROWER_WALLET,
        amount: 30_0000000n,
        coveredByReserves: 10_0000000n,
        socialized: 20_0000000n,
      },
    });

    const response = await LendingController.liquidate({
      params: { id: POOL_ID, borrowerId: BORROWER_ID },
      body: { txHash: TX_HASH },
      headers: authHeaders,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, any>;
    expect(body.closed).toBe(true);
    expect(body.badDebt).toEqual({
      amount: '30.0000000',
      coveredByReserves: '10.0000000',
      socialized: '20.0000000',
    });
  });

  it('returns reconciled: true on partial reconciliation with clamping', async () => {
    reconcileMock.mockResolvedValueOnce({
      txHash: TX_HASH,
      poolId: POOL_ID,
      borrowerId: BORROWER_ID,
      closed: false,
      reconciled: true,
      unmatched: false,
      debtRepaid: '50.0000000',
      collateralSeized: '60.0000000',
      applied: true,
    });

    const response = await LendingController.liquidate({
      params: { id: POOL_ID, borrowerId: BORROWER_ID },
      body: { txHash: TX_HASH },
      headers: authHeaders,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, any>;
    expect(body.closed).toBe(false);
    expect(body.reconciled).toBe(true);
  });

  it('returns 409 POSITION_NOT_FOUND idempotently for an unmatched position', async () => {
    reconcileMock.mockResolvedValue({
      txHash: TX_HASH,
      poolId: POOL_ID,
      borrowerId: BORROWER_ID,
      closed: false,
      reconciled: false,
      unmatched: true,
      debtRepaid: '50.0000000',
      collateralSeized: '60.0000000',
      applied: true,
    });

    await expect(
      LendingController.liquidate({
        params: { id: POOL_ID, borrowerId: BORROWER_ID },
        body: { txHash: TX_HASH },
        headers: authHeaders,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'POSITION_NOT_FOUND' });

    reconcileMock.mockResolvedValue({
      txHash: TX_HASH,
      poolId: POOL_ID,
      borrowerId: BORROWER_ID,
      closed: false,
      reconciled: false,
      unmatched: true,
      debtRepaid: '50.0000000',
      collateralSeized: '60.0000000',
      applied: false,
    });

    await expect(
      LendingController.liquidate({
        params: { id: POOL_ID, borrowerId: BORROWER_ID },
        body: { txHash: TX_HASH },
        headers: authHeaders,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'POSITION_NOT_FOUND' });

    expect(notifyMock).not.toHaveBeenCalled();
    expect(invalidateMock).not.toHaveBeenCalled();
  });

  it('returns stored result on duplicate and concurrent txHash without double-notifying', async () => {
    let seen = false;
    reconcileMock.mockImplementation(async () => {
      const applied = !seen;
      seen = true;
      return {
        txHash: TX_HASH,
        poolId: POOL_ID,
        borrowerId: BORROWER_ID,
        closed: false,
        reconciled: false,
        unmatched: false,
        debtRepaid: '50.0000000',
        collateralSeized: '60.0000000',
        applied,
      };
    });

    const [first, second] = await Promise.all([
      LendingController.liquidate({
        params: { id: POOL_ID, borrowerId: BORROWER_ID },
        body: { txHash: TX_HASH },
        headers: authHeaders,
      }),
      LendingController.liquidate({
        params: { id: POOL_ID, borrowerId: BORROWER_ID },
        body: { txHash: TX_HASH },
        headers: authHeaders,
      }),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toEqual(await second.json());
    expect(notifyMock).toHaveBeenCalledTimes(1);
    expect(invalidateMock).toHaveBeenCalledTimes(1);
  });

  it('returns 400 with no side effects when on-chain verification rejects the tx', async () => {
    const reasons = [
      'Transaction did not succeed on-chain',
      'Transaction invokes contract OTHER, expected CONTRACT',
      'Transaction calls repay, expected liquidate',
      'Liquidation event pool_id OTHER does not match expected pool',
      'Liquidation event borrower OTHER does not match expected borrower',
    ];

    for (const reason of reasons) {
      verifyMock.mockRejectedValueOnce(new Error(reason));
      await expect(
        LendingController.liquidate({
          params: { id: POOL_ID, borrowerId: BORROWER_ID },
          body: { txHash: TX_HASH },
          headers: authHeaders,
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_LIQUIDATION_TRANSACTION' });
    }

    expect(reconcileMock).not.toHaveBeenCalled();
    expect(invalidateMock).not.toHaveBeenCalled();
    expect(notifyMock).not.toHaveBeenCalled();
  });

  describe('linkContractPool', () => {
    it('returns 400 without saving when get_pool returns null', async () => {
      simulateGetPoolMock.mockResolvedValueOnce(null);

      await expect(
        LendingController.linkContractPool({
          params: { id: POOL_ID },
          body: { contractPoolId: LEGACY_CONTRACT_POOL_ID },
          headers: {},
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_CONTRACT_POOL' });

      expect(linkPoolMock).not.toHaveBeenCalled();
    });

    it('returns 400 without saving when asset_address mismatches', async () => {
      simulateGetPoolMock.mockResolvedValueOnce({ assetAddress: OTHER_ASSET_ADDRESS });

      await expect(
        LendingController.linkContractPool({
          params: { id: POOL_ID },
          body: { contractPoolId: LEGACY_CONTRACT_POOL_ID },
          headers: {},
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: 'ASSET_MISMATCH' });

      expect(linkPoolMock).not.toHaveBeenCalled();
    });

    it('returns 200 no-op when pool already has the same contractPoolId', async () => {
      findPoolByIdMock.mockResolvedValueOnce({
        ...basePool,
        contractPoolId: LEGACY_CONTRACT_POOL_ID,
      });

      const response = await LendingController.linkContractPool({
        params: { id: POOL_ID },
        body: { contractPoolId: LEGACY_CONTRACT_POOL_ID },
        headers: {},
      });

      expect(response.status).toBe(200);
      expect(simulateGetPoolMock).not.toHaveBeenCalled();
      expect(linkPoolMock).not.toHaveBeenCalled();
    });

    it('returns 409 when relinking an already-linked pool to a different id', async () => {
      findPoolByIdMock.mockResolvedValueOnce({
        ...basePool,
        contractPoolId: 'already-linked-id',
      });

      await expect(
        LendingController.linkContractPool({
          params: { id: POOL_ID },
          body: { contractPoolId: LEGACY_CONTRACT_POOL_ID },
          headers: {},
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'CONTRACT_POOL_CONFLICT' });

      expect(linkPoolMock).not.toHaveBeenCalled();
    });

    it('returns 409 when contractPoolId is already linked to another pool', async () => {
      findByContractPoolIdMock.mockResolvedValueOnce({
        ...basePool,
        id: OTHER_POOL_ID,
        contractPoolId: LEGACY_CONTRACT_POOL_ID,
      });

      await expect(
        LendingController.linkContractPool({
          params: { id: POOL_ID },
          body: { contractPoolId: LEGACY_CONTRACT_POOL_ID },
          headers: {},
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'CONTRACT_POOL_CONFLICT' });

      expect(linkPoolMock).not.toHaveBeenCalled();
    });

    it('links a legacy pool and invalidates cache when get_pool matches', async () => {
      const response = await LendingController.linkContractPool({
        params: { id: POOL_ID },
        body: { contractPoolId: LEGACY_CONTRACT_POOL_ID },
        headers: {},
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, any>;
      expect(body.contractPoolId).toBe(LEGACY_CONTRACT_POOL_ID);
      expect(linkPoolMock).toHaveBeenCalledWith(POOL_ID, LEGACY_CONTRACT_POOL_ID);
      expect(invalidateMock).toHaveBeenCalledTimes(1);
    });
  });
});

const skipIfNoDatabase = !process.env.DATABASE_URL;

describe.skipIf(skipIfNoDatabase)(
  'LendingRepository liquidation reconciliation (PostgreSQL)',
  () => {
    let borrowerId: string;
    let poolId: string;
    let secondPoolId: string;
    const createdHashes: string[] = [];

    const makeHash = (prefix: string): string => {
      const hash = `${prefix}${'0'.repeat(64)}`.slice(0, 64);
      createdHashes.push(hash);
      return hash;
    };

    beforeAll(async () => {
      if (skipIfNoDatabase) return;
      const borrower = await userRepository.getOrCreateByWallet(Keypair.random().publicKey());
      borrowerId = borrower.id;
    });

    beforeEach(async () => {
      if (skipIfNoDatabase) return;
      const pool = await lendingRepository.create({
        name: 'Liquidation Test Pool',
        asset: 'USDC',
        assetAddress: ASSET_ADDRESS,
        totalDeposits: '1000.0000000',
        totalBorrows: '110.0000000',
        availableLiquidity: '890.0000000',
        utilizationRate: '11.00',
        collateralFactor: '0.75',
        liquidationThreshold: '0.80',
        liquidationPenalty: '0.05',
        reserveFactor: 1000,
        isActive: true,
      });
      poolId = pool.id;

      const secondPool = await lendingRepository.create({
        name: 'Second Liquidation Test Pool',
        asset: 'USDC',
        assetAddress: ASSET_ADDRESS,
        totalDeposits: '500.0000000',
        totalBorrows: '0.0000000',
        availableLiquidity: '500.0000000',
        utilizationRate: '0.00',
        collateralFactor: '0.75',
        liquidationThreshold: '0.80',
        liquidationPenalty: '0.05',
        reserveFactor: 1000,
        isActive: true,
      });
      secondPoolId = secondPool.id;
    });

    afterEach(async () => {
      if (skipIfNoDatabase) return;
      for (const hash of createdHashes.splice(0, createdHashes.length)) {
        await db.delete(transactions).where(eq(transactions.hash, hash));
      }
      if (poolId) {
        await db.delete(borrowPositions).where(eq(borrowPositions.poolId, poolId));
        await db.delete(lendingPools).where(eq(lendingPools.id, poolId));
      }
      if (secondPoolId) {
        await db.delete(borrowPositions).where(eq(borrowPositions.poolId, secondPoolId));
        await db.delete(lendingPools).where(eq(lendingPools.id, secondPoolId));
      }
    });

    afterAll(async () => {
      if (skipIfNoDatabase || !borrowerId) return;
      await db.delete(users).where(eq(users.id, borrowerId));
    });

    async function seedPosition(principal: string, accruedInterest: string, collateral: string) {
      await db.insert(borrowPositions).values({
        poolId,
        borrowerId,
        principal,
        accruedInterest,
        collateralAmount: collateral,
        collateralAsset: ASSET_ADDRESS,
        healthFactor: '0.9000',
      });
    }

    it('full close with on-chain debt > DB debt deletes position without setting reconciled', async () => {
      await seedPosition('100.0000000', '10.0000000', '120.0000000');
      const txHash = makeHash('1a');

      const result = await lendingRepository.reconcileLiquidation({
        txHash,
        poolId,
        borrowerId,
        returnedPosition: { principal: 0n, collateralAmount: 0n },
        debtRepaid: 125_0000000n,
        collateralSeized: 120_0000000n,
        decimals: 7,
      });

      expect(result.applied).toBe(true);
      expect(result.closed).toBe(true);
      expect(result.reconciled).toBe(false);
      expect(result.unmatched).toBe(false);

      const positions = await lendingRepository.getUserBorrows(poolId, borrowerId);
      expect(positions).toHaveLength(0);

      const updatedPool = await lendingRepository.findById(poolId);
      expect(updatedPool?.totalBorrows).toBe('0.0000000');
      expect(updatedPool?.availableLiquidity).toBe('1015.0000000');
      expect(updatedPool?.utilizationRate).toBe('0.00');
    });

    it('partial liquidation with debtRepaid < dbPrincipal and accrued interest leaves exact remaining debt', async () => {
      await seedPosition('100.0000000', '10.0000000', '200.0000000');
      const txHash = makeHash('2b');

      const result = await lendingRepository.reconcileLiquidation({
        txHash,
        poolId,
        borrowerId,
        returnedPosition: { principal: 60_0000000n, collateralAmount: 140_0000000n },
        debtRepaid: 50_0000000n,
        collateralSeized: 60_0000000n,
        decimals: 7,
      });

      expect(result.closed).toBe(false);
      expect(result.reconciled).toBe(false);

      const [pos] = await lendingRepository.getUserBorrows(poolId, borrowerId);
      expect(pos?.accruedInterest).toBe('0.0000000');
      expect(pos?.principal).toBe('60.0000000');
      expect(pos?.collateralAmount).toBe('140.0000000');

      const updatedPool = await lendingRepository.findById(poolId);
      expect(updatedPool?.totalBorrows).toBe('60.0000000');
      expect(updatedPool?.availableLiquidity).toBe('940.0000000');
      expect(updatedPool?.utilizationRate).toBe('6.00');
    });

    it('partial reconciliation clamps at zero and sets reconciled when DB values are smaller', async () => {
      await seedPosition('100.0000000', '10.0000000', '50.0000000');
      const txHash = makeHash('3c');

      const result = await lendingRepository.reconcileLiquidation({
        txHash,
        poolId,
        borrowerId,
        returnedPosition: { principal: 10_0000000n, collateralAmount: 10_0000000n },
        debtRepaid: 120_0000000n,
        collateralSeized: 60_0000000n,
        decimals: 7,
      });

      expect(result.closed).toBe(false);
      expect(result.reconciled).toBe(true);

      const [pos] = await lendingRepository.getUserBorrows(poolId, borrowerId);
      expect(pos?.principal).toBe('0.0000000');
      expect(pos?.accruedInterest).toBe('0.0000000');
      expect(pos?.collateralAmount).toBe('0.0000000');
    });

    it('bad-debt write-off credits only debt_repaid to available_liquidity and stores metadata', async () => {
      await seedPosition('100.0000000', '10.0000000', '80.0000000');
      const txHash = makeHash('4d');

      const badDebt = {
        amount: '30.0000000',
        coveredByReserves: '10.0000000',
        socialized: '20.0000000',
      };

      const result = await lendingRepository.reconcileLiquidation({
        txHash,
        poolId,
        borrowerId,
        returnedPosition: { principal: 0n, collateralAmount: 0n },
        debtRepaid: 80_0000000n,
        collateralSeized: 80_0000000n,
        badDebt,
        decimals: 7,
      });

      expect(result.closed).toBe(true);
      expect(result.badDebt).toEqual(badDebt);

      const updatedPool = await lendingRepository.findById(poolId);
      expect(updatedPool?.availableLiquidity).toBe('970.0000000');
      expect(updatedPool?.totalBorrows).toBe('0.0000000');

      const [txRow] = await db.select().from(transactions).where(eq(transactions.hash, txHash));
      expect((txRow?.metadata as Record<string, unknown>)?.badDebt).toEqual(badDebt);
    });

    it('records missing position as unmatched without changing pool totals and stays idempotent', async () => {
      const txHash = makeHash('5e');

      const first = await lendingRepository.reconcileLiquidation({
        txHash,
        poolId,
        borrowerId,
        returnedPosition: { principal: 0n, collateralAmount: 0n },
        debtRepaid: 50_0000000n,
        collateralSeized: 50_0000000n,
        decimals: 7,
      });
      const second = await lendingRepository.reconcileLiquidation({
        txHash,
        poolId,
        borrowerId,
        returnedPosition: { principal: 0n, collateralAmount: 0n },
        debtRepaid: 50_0000000n,
        collateralSeized: 50_0000000n,
        decimals: 7,
      });

      expect(first.unmatched).toBe(true);
      expect(first.applied).toBe(true);
      expect(second.unmatched).toBe(true);
      expect(second.applied).toBe(false);

      const updatedPool = await lendingRepository.findById(poolId);
      expect(updatedPool?.totalBorrows).toBe('110.0000000');
      expect(updatedPool?.availableLiquidity).toBe('890.0000000');

      const txRows = await db.select().from(transactions).where(eq(transactions.hash, txHash));
      expect(txRows).toHaveLength(1);
    });

    it('handles concurrent confirmations of the same txHash idempotently', async () => {
      await seedPosition('100.0000000', '10.0000000', '200.0000000');
      const txHash = makeHash('6f');

      const input = {
        txHash,
        poolId,
        borrowerId,
        returnedPosition: { principal: 60_0000000n, collateralAmount: 140_0000000n },
        debtRepaid: 50_0000000n,
        collateralSeized: 60_0000000n,
        decimals: 7,
      };

      const [r1, r2] = await Promise.all([
        lendingRepository.reconcileLiquidation(input),
        lendingRepository.reconcileLiquidation(input),
      ]);

      expect([r1.applied, r2.applied].filter(Boolean)).toHaveLength(1);

      const updatedPool = await lendingRepository.findById(poolId);
      expect(updatedPool?.totalBorrows).toBe('60.0000000');
      expect(updatedPool?.availableLiquidity).toBe('940.0000000');

      const txRows = await db.select().from(transactions).where(eq(transactions.hash, txHash));
      expect(txRows).toHaveLength(1);
    });

    it('links legacy contract pool ids with conflict detection', async () => {
      const uniqueLegacyId = `legacy-${poolId}`;
      const otherLegacyId = `other-${poolId}`;

      const updated = await lendingRepository.linkContractPool(poolId, uniqueLegacyId);
      expect(updated.status).toBe('updated');

      const unchanged = await lendingRepository.linkContractPool(poolId, uniqueLegacyId);
      expect(unchanged.status).toBe('unchanged');

      const relink = await lendingRepository.linkContractPool(poolId, otherLegacyId);
      expect(relink).toEqual({ status: 'conflict', reason: 'already_linked' });

      const duplicate = await lendingRepository.linkContractPool(secondPoolId, uniqueLegacyId);
      expect(duplicate).toEqual({ status: 'conflict', reason: 'linked_elsewhere' });
    });
  },
);
