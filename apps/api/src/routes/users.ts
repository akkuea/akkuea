import { Elysia } from 'elysia';
import { z } from 'zod';
import { validate, uuidParamSchema, authPlugin } from '../middleware';
import { UserController } from '../controllers/UserController';

const walletParamSchema = z.object({
  address: z.string().length(56),
});

const updateUserSchema = z.object({
  email: z.string().email().optional(),
  displayName: z.string().min(2).max(50).optional(),
});

export const userRoutes = new Elysia({ prefix: '/users' })
  // GET /users/:id - Get user by ID
  .use(validate({ params: uuidParamSchema }))
  .get('/:id', async (ctx) => UserController.getById(ctx), {
    detail: {
      summary: 'Get user by ID',
      description: 'Retrieve a user by their UUID',
      tags: ['Users'],
    },
  })

  // GET /users/wallet/:address - Get user by wallet address
  .use(validate({ params: walletParamSchema }))
  .get('/wallet/:address', async (ctx) => UserController.getByWallet(ctx), {
    detail: {
      summary: 'Get user by wallet address',
      description: 'Retrieve a user by their Stellar wallet address',
      tags: ['Users'],
    },
  })

  // Protected Routes
  .use(authPlugin)
  // GET /users/me - Get current user profile
  .get('/me', async (ctx) => UserController.getProfile(ctx), {
    detail: {
      summary: 'Get current user profile',
      description: 'Retrieve the authenticated user profile',
      tags: ['Users'],
    },
  })

  // PATCH /users/me - Update current user profile
  .use(validate({ body: updateUserSchema }))
  .patch('/me', async (ctx) => UserController.updateProfile(ctx), {
    detail: {
      summary: 'Update current user profile',
      description: 'Update the authenticated user profile information',
      tags: ['Users'],
    },
  });
