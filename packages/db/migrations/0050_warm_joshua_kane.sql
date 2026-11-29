CREATE TABLE "panel_backups" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "panel_backups_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"s3_target_id" integer,
	"key" text NOT NULL,
	"size_bytes" bigint,
	"sha256" text,
	"key_fingerprint" text NOT NULL,
	"manifest" jsonb,
	"error" text,
	"created_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "panel_backups" ADD CONSTRAINT "panel_backups_s3_target_id_s3_targets_id_fk" FOREIGN KEY ("s3_target_id") REFERENCES "public"."s3_targets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "panel_backups" ADD CONSTRAINT "panel_backups_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "panel_backups_status_idx" ON "panel_backups" USING btree ("status");