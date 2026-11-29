ALTER TABLE "plans" ADD COLUMN "max_dns_zones" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "max_dns_zones" integer;--> statement-breakpoint
UPDATE "users" AS u SET "max_dns_zones" = z.n FROM (SELECT "owner_user_id", count(*)::int AS n FROM "dns_zones" GROUP BY "owner_user_id") AS z WHERE u."id" = z."owner_user_id" AND u."max_dns_zones" IS NULL;
