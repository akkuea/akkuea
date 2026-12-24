import { describe, expect, it } from 'bun:test';
import { Elysia } from 'elysia';
import jsonwebtoken from 'jsonwebtoken';
import {
  getTestJwtSecret,
  OTHER_TEST_JWT_SECRET,
} from '../tests/helpers/jwtTestHelper';
import { getJwtSecret } from '../config/jwt';
import { authPlugin } from '../middleware/auth';
import { errorHandler } from '../middleware/errorHandler';

describe('JWT configuration and authPlugin rejection', () => {
  it('getJwtSecret fails when JWT_SECRET is missing, short, or uses the legacy placeholder', () => {
    expect(() => getJwtSecret({})).toThrow(/JWT_SECRET is required/);
    expect(() => getJwtSecret({ JWT_SECRET: 'short-secret' })).toThrow(
      /at least 32 characters/,
    );
    expect(() => getJwtSecret({ JWT_SECRET: '   short-padded   ' })).toThrow(
      /at least 32 characters/,
    );
    expect(() =>
      getJwtSecret({
        JWT_SECRET: ['super', 'secret', 'default', 'key', 'for', 'dev'].join('-'),
      }),
    ).toThrow(/default placeholder/);
  });

  it('rejects a token signed with a different secret with HTTP 401 and accepts the configured secret', async () => {
    const activeSecret = getTestJwtSecret();
    const app = new Elysia()
      .use(errorHandler)
      .use(authPlugin)
      .get('/protected', async ({ getAuthenticatedUser }) => {
        const user = await getAuthenticatedUser();
        return { user };
      });

    const wrongSecretToken = jsonwebtoken.sign(
      { id: 'user-1', walletAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2T' },
      OTHER_TEST_JWT_SECRET,
    );

    const rejected = await app.handle(
      new Request('http://localhost/protected', {
        headers: { Authorization: `Bearer ${wrongSecretToken}` },
      }),
    );
    expect(rejected.status).toBe(401);

    const validToken = jsonwebtoken.sign(
      { id: 'user-1', walletAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2T' },
      activeSecret,
    );

    const accepted = await app.handle(
      new Request('http://localhost/protected', {
        headers: { Authorization: `Bearer ${validToken}` },
      }),
    );
    expect(accepted.status).toBe(200);
  });
});
