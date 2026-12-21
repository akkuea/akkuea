ALTER TYPE "public"."kyc_document_type" ADD VALUE IF NOT EXISTS 'other';--> statement-breakpoint
DELETE FROM "kyc_documents"
WHERE "id" IN (
	SELECT "id"
	FROM (
		SELECT
			"id",
			ROW_NUMBER() OVER (
				PARTITION BY "user_id", "type"
				ORDER BY "uploaded_at" DESC, "id" DESC
			) AS rn
		FROM "kyc_documents"
	) ranked
	WHERE ranked.rn > 1
);--> statement-breakpoint
DROP INDEX IF EXISTS "kyc_documents_user_id_type_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "kyc_documents_user_id_type_unique" ON "kyc_documents" USING btree ("user_id","type");
