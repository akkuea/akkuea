import { describe, expect, it } from 'bun:test';
import { Elysia } from 'elysia';
import { JWT_SECRET_MIN_LENGTH, JWT_SECRET_PLACEHOLDER, VALID_UUID } from '@akkuea/shared';
import { JWT_SECRET, resolveJwtSecret } from '../config/jwt';
import { authPlugin } from '../middleware/auth';
import { errorHandler } from '../middleware/errorHandler';
import { TEST_JWT_SECRET, signTestToken } from '../../test/helpers/jwt';

const TEST_WALLET = 'GCVCMAB2RFWXYUOURL7XY3MW6LZUK6FQ5T6E7UFRHH4Y6OL43WER4QYF';
const OTHER_SECRET = 'a-completely-different-secret-0123456789abcdef';

describe('resolveJwtSecret', () => {
  it('returns a valid secret unchanged', () => {
    const secret = 'x'.repeat(JWT_SECRET_MIN_LENGTH);
    expect(resolveJwtSecret({ JWT_SECRET: secret })).toBe(secret);
  });

  it('throws when JWT_SECRET is unset', () => {
    expect(() => resolveJwtSecret({})).toThrow(/JWT_SECRET/);
  });

  it('throws when JWT_SECRET is empty', () => {
    expect(() => resolveJwtSecret({ JWT_SECRET: '' })).toThrow(/JWT_SECRET/);
  });

  it('throws when JWT_SECRET is shorter than the minimum', () => {
    expect(() => resolveJwtSecret({ JWT_SECRET: 'x'.repeat(JWT_SECRET_MIN_LENGTH - 1) })).toThrow(
      /at least 32 characters/,
    );
  });

  it('throws when JWT_SECRET is the old public placeholder', () => {
    expect(() => resolveJwtSecret({ JWT_SECRET: JWT_SECRET_PLACEHOLDER })).toThrow(/placeholder/);
  });

  it('exports the secret the test preload configured', () => {
    expect(JWT_SECRET).toBe(TEST_JWT_SECRET);
  });
});

describe('authPlugin token verification', () => {
  const app = new Elysia()
    .use(errorHandler)
    .use(authPlugin)
    .get('/whoami', async (ctx) => {
      return ctx.getAuthenticatedUser();
    });

  const call = (token?: string) =>
    app.handle(
      new Request('http://localhost/whoami', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }),
    );

  it('accepts a token signed with the configured secret', async () => {
    const res = await call(signTestToken({ id: VALID_UUID, walletAddress: TEST_WALLET }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: VALID_UUID, walletAddress: TEST_WALLET });
  });

  it('rejects a token signed with a different secret with 401', async () => {
    const res = await call(
      signTestToken({ id: VALID_UUID, walletAddress: TEST_WALLET }, OTHER_SECRET),
    );
    expect(res.status).toBe(401);
  });

  it('rejects a token forged with the old public placeholder with 401', async () => {
    const res = await call(
      signTestToken({ id: VALID_UUID, walletAddress: TEST_WALLET }, JWT_SECRET_PLACEHOLDER),
    );
    expect(res.status).toBe(401);
  });

  it('rejects a request with no token with 401', async () => {
    expect((await call()).status).toBe(401);
  });
});
