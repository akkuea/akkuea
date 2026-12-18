# Idempotency keys

The existing money-moving routes that use the idempotency middleware bind each wallet-scoped `Idempotency-Key` to one request. The fingerprint includes the HTTP method, the resolved URL path including route parameter values, and a SHA-256 digest of the canonical JSON body. Object keys are sorted recursively; array order and JSON value types remain significant. Query strings are not part of this fingerprint.

An identical completed request replays its successful response and status. An identical request still in flight returns `409 IDEMPOTENCY_CONFLICT`. Reusing the key with a different fingerprint returns `422 IDEMPOTENCY_KEY_REUSED`, whether the first response is cached or still pending. The rejected request does not execute its handler or replace the original reservation.

Migration `0020_idempotency_request_hash.sql` adds a nullable `request_hash` column. Existing rows retain a null fingerprint and are treated as mismatches, since their original request cannot be established safely. Clients must use a fresh key or wait for the existing 24-hour expiration. Expired rows can be reclaimed with a new fingerprint. Failure release, successful status replay, key-length validation, cleanup scheduling, and the set of protected routes are unchanged.

Run the migration with `bun run db:migrate` from `apps/api`. The database-backed tests in `src/__tests__/idempotency.test.ts` apply the additive migration to an existing table containing a legacy row, then verify replay, mismatch rejection, concurrency, and failure release. Run them with `DATABASE_URL` pointing to the test database, then run `make check` at the repository root.
