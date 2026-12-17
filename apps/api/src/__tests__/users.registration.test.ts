import { describe, expect, it } from 'bun:test';
import { Elysia } from 'elysia';
import { userRoutes } from '../routes/users';

describe('user registration routes', () => {
  const app = new Elysia().use(userRoutes);
  const body = JSON.stringify({
    walletAddress: `G${'A'.repeat(55)}`,
    email: 'attacker@example.com',
    displayName: 'Attacker',
  });

  it('does not allow unauthenticated account creation through POST /users', async () => {
    const response = await app.handle(
      new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }),
    );

    expect(response.status).toBe(404);
  });

  it('does not allow unauthenticated account creation through POST /users/auth', async () => {
    const response = await app.handle(
      new Request('http://localhost/users/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }),
    );

    expect(response.status).toBe(404);
  });
});
