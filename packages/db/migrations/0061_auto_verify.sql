ALTER TABLE "dns_zones" ADD COLUMN "auto_verify_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dns_zones" ADD COLUMN "auto_verify_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dns_zones" ADD COLUMN "auto_verify_last_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "auto_verify_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "auto_verify_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "auto_verify_last_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mail"."domains" ADD COLUMN "auto_verify_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mail"."domains" ADD COLUMN "auto_verify_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mail"."domains" ADD COLUMN "auto_verify_last_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "dns_zones_auto_verify_idx" ON "dns_zones" USING btree ("auto_verify_next_at");--> statement-breakpoint
CREATE INDEX "domains_auto_verify_idx" ON "domains" USING btree ("auto_verify_next_at");--> statement-breakpoint
CREATE INDEX "mail_domains_auto_verify_idx" ON "mail"."domains" USING btree ("auto_verify_next_at");--> statement-breakpoint
UPDATE "domains" SET "auto_verify_since" = now(), "auto_verify_next_at" = now() WHERE "verified_at" IS NULL;--> statement-breakpoint
UPDATE "dns_zones" SET "auto_verify_since" = now(), "auto_verify_next_at" = now() WHERE "verified_at" IS NULL;--> statement-breakpoint
UPDATE "mail"."domains" SET "auto_verify_since" = now(), "auto_verify_next_at" = now() WHERE "verified_at" IS NULL;
