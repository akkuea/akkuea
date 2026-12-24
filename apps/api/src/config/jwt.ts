import { jwtSecretSchema } from '@akkuea/shared';

/**
 * Reads and validates the JWT signing secret from `process.env.JWT_SECRET`.
 *
 * No fallback literal exists in production code: missing, short, or
 * placeholder values fail fast with a clear configuration error.
 */
export function getJwtSecret(): string {
  const parsed = jwtSecretSchema.safeParse(process.env.JWT_SECRET);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? 'JWT_SECRET is invalid';
    throw new Error(`Invalid JWT configuration: ${reason}`);
  }
  return parsed.data;
}
