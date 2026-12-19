WITH ranked AS (
  SELECT
    id,
    pool_id,
    depositor_id,
    ROW_NUMBER() OVER (
      PARTITION BY pool_id, depositor_id
      ORDER BY deposited_at ASC, id ASC
    ) AS rn
  FROM deposit_positions
),
merged AS (
  SELECT
    pool_id,
    depositor_id,
    SUM(amount) AS total_amount,
    SUM(shares) AS total_shares,
    SUM(accrued_interest) AS total_accrued_interest,
    MIN(deposited_at) AS earliest_deposited_at,
    MAX(last_accrual_at) AS latest_accrual_at
  FROM deposit_positions
  GROUP BY pool_id, depositor_id
  HAVING COUNT(*) > 1
)
UPDATE deposit_positions dp
SET
  amount = m.total_amount,
  shares = m.total_shares,
  accrued_interest = m.total_accrued_interest,
  deposited_at = m.earliest_deposited_at,
  last_accrual_at = m.latest_accrual_at
FROM ranked r
JOIN merged m
  ON m.pool_id = r.pool_id
 AND m.depositor_id = r.depositor_id
WHERE dp.id = r.id
  AND r.rn = 1;--> statement-breakpoint
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY pool_id, depositor_id
      ORDER BY deposited_at ASC, id ASC
    ) AS rn
  FROM deposit_positions
)
DELETE FROM deposit_positions
WHERE id IN (SELECT id FROM ranked WHERE rn > 1);--> statement-breakpoint
DROP INDEX IF EXISTS "deposit_positions_pool_id_depositor_id_idx";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "deposit_positions_pool_id_depositor_id_unique"
  ON "deposit_positions" USING btree ("pool_id", "depositor_id");
