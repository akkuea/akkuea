import jwt from 'jsonwebtoken';

/**
 * The secret every API test signs and verifies with. `test/setup.ts` (bun test
 * preload, see bunfig.toml) exports it as `JWT_SECRET` before any test file
 * loads, so `src/config/jwt.ts` picks up the same value. Test-only: it is
 * random-looking, not a real credential, and is never used outside `bun test`.
 */
export const TEST_JWT_SECRET = 'test-only-jwt-secret-0f3a9c7d1b5e4a68';

/** Sign a session token the way `POST /auth/session` does (HS256). */
export function signTestToken(
  payload: { id: string; walletAddress: string },
  secret: string = TEST_JWT_SECRET,
): string {
  return jwt.sign(payload, secret);
}
