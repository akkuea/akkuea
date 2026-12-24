import { jwtSecretSchema } from '@akkuea/shared';

/**
 * Read and validate the session JWT signing secret from environment variables.
 *
 * `JWT_SECRET` is validated at startup by `validateApiEnv`; it is re-validated
 * here so `authPlugin` and `authRoutes` always share the same verified secret
 * and never fall back to a public default literal.
 */
export function getJwtSecret(
  env: Record<string, string | undefined> = process.env,
): string {
  const parsed = jwtSecretSchema.safeParse(env.JWT_SECRET);
  if (!parsed.success) {
    throw new Error(
      `Invalid JWT_SECRET: ${
        parsed.error.issues[0]?.message ?? 'JWT_SECRET is required'
      }`,
    );
  }
  return parsed.data;
}
