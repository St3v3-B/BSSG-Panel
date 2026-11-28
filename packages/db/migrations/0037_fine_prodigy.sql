CREATE TABLE "mail"."user_quotas" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"max_domains" integer DEFAULT 0 NOT NULL,
	"max_mailboxes" integer DEFAULT 0 NOT NULL,
	"max_aliases" integer DEFAULT 0 NOT NULL,
	"max_storage_mb" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail"."domains" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mail"."domains" ADD COLUMN "verify_token" text;--> statement-breakpoint
-- Bestaande domeinen (allemaal door een admin gemaakt) gelden als geverifieerd.
UPDATE "mail"."domains" SET "verified_at" = "created_at" WHERE "verified_at" IS NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "mail_domains" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "mail_mailboxes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "mail_aliases" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "mail_storage_mb" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mail"."user_quotas" ADD CONSTRAINT "user_quotas_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_domains_owner_idx" ON "mail"."domains" USING btree ("owner_user_id");--> statement-breakpoint
CREATE OR REPLACE VIEW "mail"."v_aliases" AS (select a.address, a.goto from mail.aliases a join mail.domains d on d.id = a.domain_id where a.active and d.active and d.verified_at is not null);--> statement-breakpoint
CREATE OR REPLACE VIEW "mail"."v_display_names" AS (select m.address, btrim(m.name) as name from mail.mailboxes m join mail.domains d on d.id = m.domain_id where m.active and d.active and d.verified_at is not null and btrim(coalesce(m.name, '')) <> '');--> statement-breakpoint
CREATE OR REPLACE VIEW "mail"."v_domains" AS (select domain from mail.domains where active and verified_at is not null);--> statement-breakpoint
CREATE OR REPLACE VIEW "mail"."v_mailboxes" AS (select m.address, d.domain, m.local_part, m.password_hash, m.quota_mb, d.domain || '/' || m.local_part || '/' as maildir from mail.mailboxes m join mail.domains d on d.id = m.domain_id where m.active and d.active and d.verified_at is not null);--> statement-breakpoint
CREATE OR REPLACE VIEW "mail"."v_senders" AS (select m.address as sender, m.address as login from mail.mailboxes m join mail.domains d on d.id = m.domain_id where m.active and d.active and d.verified_at is not null union select a.address as sender, mb.address as login from mail.aliases a join mail.domains d on d.id = a.domain_id cross join lateral unnest(string_to_array(a.goto, ',')) as g(target) join mail.mailboxes mb on mb.address = lower(trim(g.target)) and mb.active join mail.domains md on md.id = mb.domain_id and md.active and md.verified_at is not null where a.active and d.active and d.verified_at is not null and a.address not like '@%');