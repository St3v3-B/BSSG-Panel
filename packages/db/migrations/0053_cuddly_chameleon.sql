CREATE TABLE "backup_keys" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "backup_keys_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"public_key" text NOT NULL,
	"identity_enc" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "backup_keys_public_key_unique" UNIQUE("public_key")
);
--> statement-breakpoint
CREATE TABLE "mail"."owner_access" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"has_mail" boolean NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "encryption_key_id" integer;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD COLUMN "encryption_key_id" integer;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "mail_send_limit_hour" integer;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "mail_send_limit_day" integer;--> statement-breakpoint
ALTER TABLE "mail"."owner_access" ADD CONSTRAINT "owner_access_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "backup_keys_one_active" ON "backup_keys" USING btree ((true)) WHERE retired_at IS NULL;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_encryption_key_id_backup_keys_id_fk" FOREIGN KEY ("encryption_key_id") REFERENCES "public"."backup_keys"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD CONSTRAINT "backup_items_encryption_key_id_backup_keys_id_fk" FOREIGN KEY ("encryption_key_id") REFERENCES "public"."backup_keys"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- De bestaande panelsleutel (settings.backup_key) wordt de eerste sleutel van de ring; alle bestaande versleutelde
-- backups krijgen die sleutel (vóór de sleutelring bestond er precies één).
INSERT INTO "backup_keys" ("public_key", "identity_enc", "created_at")
  SELECT "value"->>'publicKey', "value"->>'identityEnc', COALESCE(("value"->>'createdAt')::timestamptz, now())
  FROM "settings" WHERE "key" = 'backup_key' AND jsonb_typeof("value"->'publicKey') = 'string' AND jsonb_typeof("value"->'identityEnc') = 'string';--> statement-breakpoint
UPDATE "backups" SET "encryption_key_id" = (SELECT "id" FROM "backup_keys" ORDER BY "id" LIMIT 1) WHERE "encryption" = 'age' AND "encryption_key_id" IS NULL;--> statement-breakpoint
UPDATE "mail"."backup_items" SET "encryption_key_id" = (SELECT "id" FROM "backup_keys" ORDER BY "id" LIMIT 1) WHERE "encryption" = 'age' AND "encryption_key_id" IS NULL;--> statement-breakpoint
DELETE FROM "settings" WHERE "key" = 'backup_key' AND EXISTS (SELECT 1 FROM "backup_keys" WHERE "public_key" = "settings"."value"->>'publicKey');