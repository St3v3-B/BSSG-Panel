ALTER TABLE "backups" ADD COLUMN "encryption" text;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "verify_status" text;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "verify_error" text;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "verify_details" jsonb;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD COLUMN "encryption" text;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "object_lock_mode" text;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "object_lock_days" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "verify_interval_days" integer;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "last_verify_at" timestamp with time zone;