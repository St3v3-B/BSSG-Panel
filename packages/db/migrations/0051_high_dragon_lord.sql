ALTER TABLE "backups" ADD COLUMN "md5" text;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD COLUMN "md5" text;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD COLUMN "verify_status" text;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD COLUMN "verify_error" text;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD COLUMN "verify_details" jsonb;--> statement-breakpoint
ALTER TABLE "panel_backups" ADD COLUMN "md5" text;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "last_mail_verify_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "server_backup_settings" ADD COLUMN "last_check_at" timestamp with time zone;