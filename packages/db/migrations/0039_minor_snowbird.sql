ALTER TABLE "domains" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "verify_check" jsonb;--> statement-breakpoint
-- Domeinverificatie: bestaande domeinen gelden als geverifieerd (grandfathering, zie docs/websites.md).
UPDATE "domains" SET "verified_at" = "created_at" WHERE "verified_at" IS NULL;
