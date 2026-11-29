ALTER TABLE "s3_targets" ADD COLUMN "kind" text DEFAULT 's3' NOT NULL;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "host" text;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "port" integer;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "username" text;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "password_enc" text;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "path" text;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "share" text;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "domain" text;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "ftp_tls" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "s3_targets" ADD COLUMN "host_key" text;