import { Elysia } from 'elysia';
import { z } from 'zod';
import {
  validate,
  uuidParamSchema,
  paginationQuerySchema,
  rateLimit,
  walletKeyGenerator,
  authPlugin,
  idempotency,
} from '../middleware';
import { LendingController } from '../controllers/LendingController';
import { positionService } from '../services/PositionService';
import { isLiquidatorAuthorized } from '../utils/liquidatorAuth';
import { isInternalOperationsAuthorized } from '../utils/internalOperationsAuth';

const poolQuerySchema = paginationQuerySchema.extend({
  asset: z.string().optional(),
  isActive: z.coerce.boolean().optional(),
});

const poolIdParamSchema = uuidParamSchema;

const stellarAddressSchema = z
  .string()
  .refine(
    (value: string) => positionService.validateAddress(value),
    'Invalid Stellar address format',
  );

const poolUserParamsSchema = z.object({
  id: z.uuid('Invalid UUID format'),
  address: stellarAddressSchema,
});

const liquidationParamsSchema = z.object({
  id: z.uuid('Invalid pool UUID format'),
  borrowerId: z.uuid('Invalid borrower UUID format'),
});

const liquidateSchema = z.object({
  txHash: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'txHash must be a 64-character hex string'),
});

const linkContractPoolSchema = z.object({
  contractPoolId: z.string().min(1, 'contractPoolId is required'),
});

// `as: 'scoped'` is required for the same reason as `liquidatorAuth` below:
// a default-scope hook would not apply to routes registered inside the group.
const internalOperationsAuth = new Elysia({
  name: 'internal-operations-auth',
}).onBeforeHandle({ as: 'scoped' }, ({ headers, set }) => {
  if (!isInternalOperationsAuthorized(headers as Record<string, string | undefined>)) {
    set.status = 403;
    return {
      success: false,
      error: 'FORBIDDEN',
      message: 'Internal operations access required',
      timestamp: new Date().toISOString(),
    };
  }
});

// `as: 'scoped'` is required: a default-scope (`'local'`) hook only applies
// to routes defined directly on this instance, not to the routes of whoever
// calls `.use(liquidatorAuth)` (here, lendingRoutes' liquidate group below),
// so without it the liquidate endpoint runs with no authentication at all.
const liquidatorAuth = new Elysia({ name: 'liquidator-auth' }).onBeforeHandle(
  { as: 'scoped' },
  ({ headers, set }) => {
    if (!isLiquidatorAuthorized(headers as Record<string, string | undefined>)) {
      set.status = 403;
      return {
        success: false,
        error: 'FORBIDDEN',
        message: 'Liquidator access required',
        timestamp: new Date().toISOString(),
      };
    }
  },
);

const depositSchema = z.object({
  amount: z.string().regex(/^\d+(\.\d+)?$/, 'Must be a positive decimal string'),
});

const withdrawSchema = z.object({
  amount: z.string().regex(/^\d+(\.\d+)?$/, 'Must be a positive decimal string'),
});

const borrowSchema = z.object({
  borrowAmount: z.string().regex(/^\d+(\.\d+)?$/, 'Must be a positive decimal string'),
  collateralAmount: z.string().regex(/^\d+(\.\d+)?$/, 'Must be a positive decimal string'),
  collateralAsset: stellarAddressSchema,
});

const repaySchema = z.object({
  amount: z.string().regex(/^\d+(\.\d+)?$/, 'Must be a positive decimal string'),
});

const createPoolSchema = z.object({
  name: z.string().min(1).max(255),
  asset: z.string().min(1).max(20),
  assetAddress: stellarAddressSchema,
  collateralFactor: z.string().regex(/^\d+(\.\d+)?$/),
  liquidationThreshold: z.string().regex(/^\d+(\.\d+)?$/),
  liquidationPenalty: z.string().regex(/^\d+(\.\d+)?$/),
  reserveFactor: z.coerce.number().int().nonnegative().optional(),
});

// Every route below registers its own `validate()` inside a group, so the
// scoped hook only covers the route written next to it. Using `.use()` at
// instance level would keep the first schema in scope for every later route
// and reject valid requests.
export const lendingRoutes = new Elysia({ prefix: '/lending' })
  // PUBLIC ROUTES
  // GET /pools - List pools with pagination and filters
  .group('', (app) =>
    app
      .use(validate({ query: poolQuerySchema }))
      .get('/pools', async (ctx) => LendingController.getPools(ctx), {
        detail: {
          summary: 'List lending pools',
          description: 'Retrieve lending pools with pagination and optional filters',
          tags: ['Lending'],
        },
      }),
  )

  // GET /pools/:id - Get single pool
  .group('', (app) =>
    app
      .use(validate({ params: poolIdParamSchema }))
      .get('/pools/:id', async (ctx) => LendingController.getPool(ctx), {
        detail: {
          summary: 'Get lending pool',
          description: 'Retrieve a single lending pool by its UUID',
          tags: ['Lending'],
        },
      }),
  )

  // GET /pools/:id/user/:address/deposits - Get user deposits
  .group('', (app) =>
    app
      .use(validate({ params: poolUserParamsSchema }))
      .get(
        '/pools/:id/user/:address/deposits',
        async (ctx) => LendingController.getUserDeposits(ctx),
        {
          detail: {
            summary: 'Get user deposits',
            description: 'Retrieve all deposits for a user in a specific lending pool',
            tags: ['Lending'],
          },
        },
      ),
  )

  // GET /pools/:id/user/:address/borrows - Get user borrows
  .group('', (app) =>
    app
      .use(validate({ params: poolUserParamsSchema }))
      .get(
        '/pools/:id/user/:address/borrows',
        async (ctx) => LendingController.getUserBorrows(ctx),
        {
          detail: {
            summary: 'Get user borrows',
            description: 'Retrieve all borrows for a user in a specific lending pool',
            tags: ['Lending'],
          },
        },
      ),
  )

  // GET /pools/:id/user/:address/summary - Get user position summary
  .group('', (app) =>
    app
      .use(validate({ params: poolUserParamsSchema }))
      .get(
        '/pools/:id/user/:address/summary',
        async (ctx) => LendingController.getUserPositionSummary(ctx),
        {
          detail: {
            summary: 'Get user position summary',
            description: 'Retrieve a summary of a user position in a specific lending pool',
            tags: ['Lending'],
          },
        },
      ),
  )

  // PROTECTED ROUTES
  .use(authPlugin)

  // POST /pools - Create pool (auth required)
  .group('', (app) =>
    app
      .use(validate({ body: createPoolSchema }))
      .post('/pools', async (ctx) => LendingController.createPool(ctx), {
        beforeHandle: [rateLimit({ keyGenerator: walletKeyGenerator })],
        detail: {
          summary: 'Create a lending pool',
          description: 'Create a new lending pool (requires authentication)',
          tags: ['Lending'],
        },
      }),
  )

  // POST /pools/:id/deposit - Deposit into pool (auth required)
  .group('', (app) =>
    app
      .use(validate({ body: depositSchema }))
      .post('/pools/:id/deposit', async (ctx) => LendingController.deposit(ctx), {
        beforeHandle: [rateLimit()],
        detail: {
          summary: 'Deposit into pool',
          description: 'Deposit assets into a lending pool (requires authentication)',
          tags: ['Lending'],
        },
      }),
  )

  // POST /pools/:id/withdraw - Withdraw from pool (auth required)
  .group('', (app) =>
    app
      .use(validate({ body: withdrawSchema }))
      .post('/pools/:id/withdraw', async (ctx) => LendingController.withdraw(ctx), {
        beforeHandle: [rateLimit()],
        detail: {
          summary: 'Withdraw from pool',
          description: 'Withdraw assets from a lending pool (requires authentication)',
          tags: ['Lending'],
        },
      }),
  )

  // POST /pools/:id/borrow - Borrow from pool (auth required)
  .use(idempotency)
  .group('', (app) =>
    app
      .use(validate({ body: borrowSchema }))
      .post('/pools/:id/borrow', async (ctx) => LendingController.borrow(ctx), {
        beforeHandle: [rateLimit()],
        detail: {
          summary: 'Borrow from pool',
          description:
            'Borrow assets from a lending pool by providing collateral (requires authentication)',
          tags: ['Lending'],
        },
      }),
  )

  // POST /pools/:id/repay - Repay loan (auth required)
  .use(idempotency)
  .group('', (app) =>
    app
      .use(validate({ body: repaySchema }))
      .post('/pools/:id/repay', async (ctx) => LendingController.repay(ctx), {
        beforeHandle: [rateLimit()],
        detail: {
          summary: 'Repay loan',
          description: 'Repay a borrowed loan in a lending pool (requires authentication)',
          tags: ['Lending'],
        },
      }),
  )

  // POST /pools/:id/positions/:borrowerId/liquidate - Confirm an on-chain liquidation
  // (liquidator role required). The API never builds, signs or submits the transaction;
  // it only reconciles database state against a verified Soroban transaction.
  .use(liquidatorAuth)
  .group('', (app) =>
    app
      .use(validate({ params: liquidationParamsSchema, body: liquidateSchema }))
      .post(
        '/pools/:id/positions/:borrowerId/liquidate',
        async (ctx) => LendingController.liquidate(ctx),
        {
          detail: {
            summary: 'Confirm liquidation',
            description:
              'Reconcile database state with a confirmed on-chain liquidation transaction (requires liquidator role)',
            tags: ['Lending'],
          },
        },
      ),
  )

  // PUT /pools/:id/contract-pool - Link a legacy pool to its on-chain pool id
  // (internal operations only).
  .use(internalOperationsAuth)
  .group('', (app) =>
    app
      .use(validate({ params: poolIdParamSchema, body: linkContractPoolSchema }))
      .put('/pools/:id/contract-pool', async (ctx) => LendingController.linkContractPool(ctx), {
        detail: {
          summary: 'Link legacy pool to on-chain pool id',
          description:
            'Set the on-chain pool_id for a legacy pool whose on-chain id differs from its UUID (requires internal operations access)',
          tags: ['Lending'],
        },
      }),
  );
