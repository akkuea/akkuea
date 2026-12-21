ALTER TABLE "lending_pools" ADD COLUMN IF NOT EXISTS "creation_tx_hash" varchar(64);
