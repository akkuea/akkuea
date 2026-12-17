import { Elysia } from 'elysia';
import { transactionQueryParamsSchema } from '@akkuea/shared';
import { authPlugin, uuidParamSchema, validate } from '../middleware';
import { TransactionController } from '../controllers/TransactionController';
import { handleError } from '../utils/errors';

export const transactionRoutes = new Elysia({ prefix: '/transactions' })
  .use(authPlugin)
  // GET /transactions - List the authenticated user's transactions
  .group('', (app) =>
    app.use(validate({ query: transactionQueryParamsSchema })).get(
      '/',
      async (ctx) => {
        try {
          return await TransactionController.listTransactions(ctx);
        } catch (error) {
          const errorResponse = handleError(error);
          ctx.set.status = errorResponse.statusCode;
          return errorResponse;
        }
      },
      {
        detail: {
          summary: 'List transactions',
          description:
            'Retrieve the authenticated user transaction history with filters and cursor pagination',
          tags: ['Transactions'],
        },
      },
    ),
  )
  // GET /transactions/:id - Get a single transaction the caller is party to
  .group('', (app) =>
    app.use(validate({ params: uuidParamSchema })).get(
      '/:id',
      async (ctx) => {
        try {
          return await TransactionController.getTransaction(ctx);
        } catch (error) {
          const errorResponse = handleError(error);
          ctx.set.status = errorResponse.statusCode;
          return errorResponse;
        }
      },
      {
        detail: {
          summary: 'Get transaction',
          description: 'Retrieve a single transaction by ID for the authenticated user',
          tags: ['Transactions'],
        },
      },
    ),
  );
