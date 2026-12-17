import { jwtSecretSchema } from '@akkuea/shared';

/**
 * Resolve the session-signing secret from an environment object.
 *
 * There is deliberately no fallback: a missing, short, or placeholder secret
 * throws, so no code path can sign or verify a session with a key that is
 * public. `validateApiEnv()` reports the same problem at startup with the full
 * setup guide; this check is the second line of defence for any entry point
 * (tests, scripts, workers) that loads the auth code without calling it.
 */
export function resolveJwtSecret(env: Record<string, string | undefined> = process.env): string {
  const result = jwtSecretSchema.safeParse(env.JWT_SECRET);
  if (!result.success) {
    const reasons = result.error.issues.map((issue) => issue.message).join('; ');
    throw new Error(
      `Invalid JWT_SECRET: ${reasons}. See docs/deployment/environment-variables.md.`,
    );
  }
  return result.data;
}

/**
 * The one place the API reads `JWT_SECRET`. Both `middleware/auth.ts` (verify)
 * and `routes/auth.ts` (sign) import it from here so they can never diverge.
 */
export const JWT_SECRET: string = resolveJwtSecret();
