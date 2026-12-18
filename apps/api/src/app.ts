import { Elysia } from 'elysia';
import { propertyRoutes } from './routes/properties';
import { marketplaceRoutes } from './routes/marketplace';
import { lendingRoutes } from './routes/lending';
import { userRoutes } from './routes/users';
import { kycRoutes } from './routes/kyc';
import { webhookRoutes } from './routes/webhooks';
import { internalOperationsRoutes } from './routes/internalOperations';
import { notificationDlqRoutes } from './routes/notificationDlq';
import { authRoutes } from './routes/auth';
import { adminRoutes } from './routes/admin';
import { ledgerRoutes } from './routes/ledger';
import { treasuryRoutes } from './routes/treasury';
import { transactionRoutes } from './routes/transactions';
import { errorHandler } from './middleware/errorHandler';
import { requestLogger } from './middleware';
import { createCorsPlugin, readCorsAllowedOrigins } from './middleware/cors';

/**
 * Base Elysia app without swagger
 * This allows tests to import the app without triggering @scalar/themes Zod incompatibility
 */
const app = new Elysia()
  .use(requestLogger)
  .use(createCorsPlugin(readCorsAllowedOrigins()))
  .use(errorHandler)
  .use(authRoutes)
  .use(propertyRoutes)
  .use(marketplaceRoutes)
  .use(lendingRoutes)
  .use(userRoutes)
  .use(kycRoutes)
  .use(webhookRoutes)
  .use(internalOperationsRoutes)
  .use(notificationDlqRoutes)
  .use(adminRoutes)
  .use(ledgerRoutes)
  .use(treasuryRoutes)
  .use(transactionRoutes);

export default app;
