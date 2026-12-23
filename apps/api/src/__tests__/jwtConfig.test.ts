import { afterEach, describe, expect, it } from 'bun:test';
import { Elysia } from 'elysia';
import jwt from 'jsonwebtoken';
import { DISALLOWED_JWT_SECRETS } from '@akkuea/shared';
import { getJwtSecret } from '../config/jwt';
import { authPlugin } from '../middleware/auth';
import { errorHandler } from '../middleware/errorHandler';
import { getTestJwtSecret } from '../test-helpers/jwt';

describe('JWT secret configuration and auth verification', () => {
  const originalJwtSecret = process.env.JWT_SECRET;

  afterEach(() => {
    if (originalJwtSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalJwtSecret;
    }
  });

  it('throws a clear error when JWT_SECRET is missing', () => {
    delete process.env.JWT_SECRET;
    expect(() => getJwtSecret()).toThrow(/JWT_SECRET/);
  });

  it('throws a clear error when JWT_SECRET is shorter than 32 characters', () => {
    process.env.JWT_SECRET = 'too-short-secret';
    expect(() => getJwtSecret()).toThrow(/32/);
  });

  it('throws a clear error when JWT_SECRET equals the old default placeholder', () => {
    process.env.JWT_SECRET = DISALLOWED_JWT_SECRETS[0];
    expect(() => getJwtSecret()).toThrow(/placeholder/i);
  });

  it('returns the configured secret when JWT_SECRET is valid', () => {
    const customSecret = 'a-valid-custom-jwt-secret-with-more-than-32-characters';
    process.env.JWT_SECRET = customSecret;
    expect(getJwtSecret()).toBe(customSecret);
  });

  it('rejects a token signed with a different secret with HTTP 401', async () => {
    const app = new Elysia()
      .use(errorHandler)
      .use(authPlugin)
      .get('/protected', async ({ getAuthenticatedUser }) => {
        const user = await getAuthenticatedUser();
        return { ok: true, user };
      });

    const forgedToken = jwt.sign(
      {
        id: '00000000-0000-0000-0000-000000000099',
        walletAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2T',
      },
      'completely-different-signing-secret-that-must-be-rejected-1234',
    );

    const rejectedRes = await app.handle(
      new Request('http://localhost/protected', {
        headers: { Authorization: `Bearer ${forgedToken}` },
      }),
    );
    expect(rejectedRes.status).toBe(401);

    const validToken = jwt.sign(
      {
        id: '00000000-0000-0000-0000-000000000099',
        walletAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2T',
      },
      getTestJwtSecret(),
    );

    const acceptedRes = await app.handle(
      new Request('http://localhost/protected', {
        headers: { Authorization: `Bearer ${validToken}` },
      }),
    );
    expect(acceptedRes.status).toBe(200);
    const body = (await acceptedRes.json()) as { ok: boolean; user: { id: string } };
    expect(body.ok).toBe(true);
    expect(body.user.id).toBe('00000000-0000-0000-0000-000000000099');
  });
});
