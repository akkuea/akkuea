CREATE TYPE "public"."tokenization_status" AS ENUM('not_started', 'pending', 'tokenized', 'failed');--> statement-breakpoint
ALTER TABLE "properties" ADD COLUMN "tokenization_status" "tokenization_status" DEFAULT 'not_started' NOT NULL;--> statement-breakpoint
ALTER TABLE "properties" ADD COLUMN "tokenization_updated_at" timestamp with time zone;--> statement-breakpoint
UPDATE "properties" SET "tokenization_status" = 'tokenized' WHERE "token_address" IS NOT NULL AND "soroban_property_id" IS NOT NULL;