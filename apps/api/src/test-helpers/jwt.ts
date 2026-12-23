/**
 * Shared test-only JWT secret helper.
 *
 * Preloaded by `apps/api/bunfig.toml` for `bun test` runs so that modules
 * importing `getJwtSecret()` have an explicit, valid test secret without any
 * hardcoded fallback in production code.
 */
export const TEST_JWT_SECRET = 'test-jwt-secret-for-akkuea-api-unit-tests-0123456789abcdef012345';

if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = TEST_JWT_SECRET;
}

export function getTestJwtSecret(): string {
  return process.env.JWT_SECRET || TEST_JWT_SECRET;
}
