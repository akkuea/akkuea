export const TEST_JWT_SECRET = 'test-jwt-secret-key-for-akkuea-api-suite-32chars!';
export const OTHER_TEST_JWT_SECRET = 'different-jwt-secret-key-for-rejection-tests-32c!';

export function getTestJwtSecret(): string {
  if (!process.env.JWT_SECRET) {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
  }
  return process.env.JWT_SECRET;
}

getTestJwtSecret();
