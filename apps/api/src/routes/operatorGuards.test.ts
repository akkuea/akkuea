import { describe, expect, it, mock, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';
import { VALID_UUID } from '@akkuea/shared';

process.env.OPERATIONS_BACKEND_CREDENTIAL = 'test-ops-secret';
process.env.LIQUIDATOR_API_KEY = 'test-liquidator-secret';

const listPropertiesMock = mock(async () => ({
  data: [],
  pagination: { page: 1, limit: 10, total: 0 },
}));
const getPropertyDetailMock = mock(async () => ({ id: VALID_UUID }));
const applyReviewActionMock = mock(async () => ({ id: VALID_UUID, reviewStatus: 'approved' }));

mock.module('../controllers/OperationalPropertyController', () => ({
  OperationalPropertyController: {
    listProperties: listPropertiesMock,
    getPropertyDetail: getPropertyDetailMock,
    applyReviewAction: applyReviewActionMock,
  },
}));

const whitelistPendingMock = mock(async () => ({ success: true, data: [] }));
const whitelistReviewMock = mock(async () => ({ success: true, txHash: 'mock_tx_hash' }));

mock.module('../controllers/WhitelistController', () => ({
  WhitelistController: {
    pending: whitelistPendingMock,
    review: whitelistReviewMock,
  },
}));

const treasuryDepositMock = mock(async () => ({ txHash: 'mock_deposit_tx' }));
const treasuryWithdrawMock = mock(async () => ({ txHash: 'mock_withdraw_tx' }));
const treasuryGetPortfolioMock = mock(async () => ({ venues: [] }));
const treasuryGetHistoryMock = mock(async () => ({ data: [] }));

mock.module('../controllers/TreasuryController', () => ({
  treasuryController: {
    getPortfolio: treasuryGetPortfolioMock,
    getPosition: mock(async () => ({})),
    getHistory: treasuryGetHistoryMock,
    deposit: treasuryDepositMock,
    withdraw: treasuryWithdrawMock,
  },
}));

const lendingLiquidateMock = mock(async () => new Response(JSON.stringify({ success: true })));
const lendingLinkContractPoolMock = mock(async () => new Response(JSON.stringify({ data: {} })));
const lendingCreatePoolMock = mock(async () => new Response(JSON.stringify({ data: {} })));

mock.module('../controllers/LendingController', () => ({
  LendingController: {
    getPools: mock(async () => new Response(JSON.stringify({ data: [] }))),
    getPool: mock(async () => new Response(JSON.stringify({ data: {} }))),
    getUserDeposits: mock(async () => new Response(JSON.stringify({ data: [] }))),
    getUserBorrows: mock(async () => new Response(JSON.stringify({ data: [] }))),
    getUserPositionSummary: mock(async () => new Response(JSON.stringify({ data: {} }))),
    createPool: lendingCreatePoolMock,
    deposit: mock(async () => new Response(JSON.stringify({ data: {} }))),
    withdraw: mock(async () => new Response(JSON.stringify({ data: {} }))),
    borrow: mock(async () => new Response(JSON.stringify({ data: {} }))),
    repay: mock(async () => new Response(JSON.stringify({ data: {} }))),
    liquidate: lendingLiquidateMock,
    linkContractPool: lendingLinkContractPoolMock,
  },
}));

// Imported after the mocks above so each route module picks up the mocked
// controllers instead of the real ones.
const { internalOperationsRoutes } = await import('./internalOperations');
const { treasuryRoutes } = await import('./treasury');
const { lendingRoutes } = await import('./lending');

const testApp = new Elysia().use(internalOperationsRoutes).use(treasuryRoutes).use(lendingRoutes);

function allControllerMocks() {
  return [
    listPropertiesMock,
    getPropertyDetailMock,
    applyReviewActionMock,
    whitelistPendingMock,
    whitelistReviewMock,
    treasuryDepositMock,
    treasuryWithdrawMock,
    lendingLiquidateMock,
    lendingLinkContractPoolMock,
    lendingCreatePoolMock,
  ];
}

beforeEach(() => {
  for (const m of allControllerMocks()) m.mockClear();
});

const reviewBody = JSON.stringify({ action: 'approve', actorWallet: 'G'.repeat(56) });
const whitelistReviewBody = JSON.stringify({ action: 'approve' });
const treasuryMovementBody = JSON.stringify({ venue: 'defindex-blend', amount: 100 });
const contractPoolBody = JSON.stringify({ contractPoolId: VALID_UUID });
const liquidationConfirmBody = JSON.stringify({ txHash: 'a'.repeat(64) });

type GuardedRoute = {
  name: string;
  path: string;
  method: string;
  body?: string;
  headerName: string;
  validKey: string;
  extraHeaders?: Record<string, string>;
  controllerMock: ReturnType<typeof mock>;
};

const guardedRoutes: GuardedRoute[] = [
  {
    name: 'GET /internal/operations/properties',
    path: '/internal/operations/properties',
    method: 'GET',
    headerName: 'x-internal-api-key',
    validKey: 'test-ops-secret',
    controllerMock: listPropertiesMock,
  },
  {
    name: 'GET /internal/operations/properties/:id',
    path: `/internal/operations/properties/${VALID_UUID}`,
    method: 'GET',
    headerName: 'x-internal-api-key',
    validKey: 'test-ops-secret',
    controllerMock: getPropertyDetailMock,
  },
  {
    name: 'POST /internal/operations/properties/:id/review',
    path: `/internal/operations/properties/${VALID_UUID}/review`,
    method: 'POST',
    body: reviewBody,
    headerName: 'x-internal-api-key',
    validKey: 'test-ops-secret',
    extraHeaders: { 'x-operator-wallet': `G${'A'.repeat(55)}` },
    controllerMock: applyReviewActionMock,
  },
  {
    name: 'GET /internal/operations/pilot/whitelist/pending',
    path: '/internal/operations/pilot/whitelist/pending',
    method: 'GET',
    headerName: 'x-internal-api-key',
    validKey: 'test-ops-secret',
    controllerMock: whitelistPendingMock,
  },
  {
    name: 'POST /internal/operations/pilot/whitelist/:id/review',
    path: `/internal/operations/pilot/whitelist/${VALID_UUID}/review`,
    method: 'POST',
    body: whitelistReviewBody,
    headerName: 'x-internal-api-key',
    validKey: 'test-ops-secret',
    controllerMock: whitelistReviewMock,
  },
  {
    name: 'POST /api/v1/treasury/deposit',
    path: '/api/v1/treasury/deposit',
    method: 'POST',
    body: treasuryMovementBody,
    headerName: 'x-internal-api-key',
    validKey: 'test-ops-secret',
    controllerMock: treasuryDepositMock,
  },
  {
    name: 'POST /api/v1/treasury/withdraw',
    path: '/api/v1/treasury/withdraw',
    method: 'POST',
    body: treasuryMovementBody,
    headerName: 'x-internal-api-key',
    validKey: 'test-ops-secret',
    controllerMock: treasuryWithdrawMock,
  },
  {
    name: 'PUT /lending/pools/:id/contract-pool',
    path: `/lending/pools/${VALID_UUID}/contract-pool`,
    method: 'PUT',
    body: contractPoolBody,
    headerName: 'x-internal-api-key',
    validKey: 'test-ops-secret',
    controllerMock: lendingLinkContractPoolMock,
  },
];

describe('Operator, treasury and liquidator guards actually apply', () => {
  for (const route of guardedRoutes) {
    describe(route.name, () => {
      it('returns 403 and never reaches the controller when no key is sent', async () => {
        const response = await testApp.handle(
          new Request(`http://localhost${route.path}`, {
            method: route.method,
            headers: { 'Content-Type': 'application/json', ...route.extraHeaders },
            body: route.body,
          }),
        );

        expect(response.status).toBe(403);
        expect(route.controllerMock).not.toHaveBeenCalled();
      });

      it('returns 403 and never reaches the controller when the key is wrong', async () => {
        const response = await testApp.handle(
          new Request(`http://localhost${route.path}`, {
            method: route.method,
            headers: {
              'Content-Type': 'application/json',
              ...route.extraHeaders,
              [route.headerName]: 'wrong-key',
            },
            body: route.body,
          }),
        );

        expect(response.status).toBe(403);
        expect(route.controllerMock).not.toHaveBeenCalled();
      });

      it('reaches the controller when the key is correct', async () => {
        const response = await testApp.handle(
          new Request(`http://localhost${route.path}`, {
            method: route.method,
            headers: {
              'Content-Type': 'application/json',
              ...route.extraHeaders,
              [route.headerName]: route.validKey,
            },
            body: route.body,
          }),
        );

        expect(response.status).not.toBe(403);
        expect(route.controllerMock).toHaveBeenCalled();
      });
    });
  }

  describe('POST /lending/pools/:id/positions/:borrowerId/liquidate', () => {
    const path = `/lending/pools/${VALID_UUID}/positions/${VALID_UUID}/liquidate`;

    it('returns 403, not 500, when no key is sent', async () => {
      const response = await testApp.handle(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: liquidationConfirmBody,
        }),
      );

      expect(response.status).toBe(403);
      expect(lendingLiquidateMock).not.toHaveBeenCalled();
    });

    it('returns 403, not 500, when the key is wrong', async () => {
      const response = await testApp.handle(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': 'wrong-key' },
          body: liquidationConfirmBody,
        }),
      );

      expect(response.status).toBe(403);
      expect(lendingLiquidateMock).not.toHaveBeenCalled();
    });

    it('reaches the controller when the key is correct', async () => {
      const response = await testApp.handle(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': 'test-liquidator-secret' },
          body: liquidationConfirmBody,
        }),
      );

      expect(response.status).not.toBe(403);
      expect(lendingLiquidateMock).toHaveBeenCalled();
    });
  });

  describe('POST /lending/pools (operator only)', () => {
    const path = '/lending/pools';
    const poolBody = JSON.stringify({
      name: 'Ops Pool',
      asset: 'USDC',
      assetAddress: 'CBFQV2RY5VHVFU3HT2I72FLXWY5YNZC37LWJSOZQCX45B76NBO4YZHM4',
      collateralFactor: '0.5',
      liquidationThreshold: '0.75',
      liquidationPenalty: '0.05',
      closeFactor: '0.5',
      reserveFactor: 1000,
    });

    it('returns 403 and never reaches the controller for a user JWT', async () => {
      const response = await testApp.handle(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-token' },
          body: poolBody,
        }),
      );

      expect(response.status).toBe(403);
      expect(lendingCreatePoolMock).not.toHaveBeenCalled();
    });

    it('returns 403 and never reaches the controller when the operations key is wrong', async () => {
      const response = await testApp.handle(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-api-key': 'wrong-key',
            'x-operator-wallet': `G${'A'.repeat(55)}`,
          },
          body: poolBody,
        }),
      );

      expect(response.status).toBe(403);
      expect(lendingCreatePoolMock).not.toHaveBeenCalled();
    });
  });

  describe('public treasury routes stay public', () => {
    it('GET /api/v1/treasury requires no key', async () => {
      const response = await testApp.handle(new Request('http://localhost/api/v1/treasury'));
      expect(response.status).not.toBe(403);
      expect(treasuryGetPortfolioMock).toHaveBeenCalled();
    });

    it('GET /api/v1/treasury/venues/:venue requires no key', async () => {
      const response = await testApp.handle(
        new Request('http://localhost/api/v1/treasury/venues/defindex-blend'),
      );
      expect(response.status).not.toBe(403);
    });

    it('GET /api/v1/treasury/history requires no key', async () => {
      const response = await testApp.handle(
        new Request('http://localhost/api/v1/treasury/history'),
      );
      expect(response.status).not.toBe(403);
      expect(treasuryGetHistoryMock).toHaveBeenCalled();
    });
  });
});
