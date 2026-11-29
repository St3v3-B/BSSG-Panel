CREATE TABLE "mail"."app_passwords" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."app_passwords_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"mailbox_id" integer NOT NULL,
	"name" text NOT NULL,
	"password_hash" text NOT NULL,
	"lookup" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_used_ip" text
);
--> statement-breakpoint
CREATE TABLE "mail"."auth_failures" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."auth_failures_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"ip" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"service" text NOT NULL,
	"username" text,
	"attempts" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail"."customer_limits" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"send_limit_hour" integer,
	"send_limit_day" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail"."ip_blocks" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."ip_blocks_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"ip" text NOT NULL,
	"reason" text NOT NULL,
	"level" integer DEFAULT 1 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"services" text[] DEFAULT '{}'::text[] NOT NULL,
	"usernames" text[] DEFAULT '{}'::text[] NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"lifted_at" timestamp with time zone,
	"lifted_by" integer,
	"created_by" integer
);
--> statement-breakpoint
CREATE TABLE "mail"."send_limit_hits" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."send_limit_hits_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"mailbox_id" integer,
	"address" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"window" text NOT NULL,
	"sent" integer NOT NULL,
	"limit" integer NOT NULL,
	"refused" integer NOT NULL,
	"queue_id" text
);
--> statement-breakpoint
DROP VIEW "mail"."v_mailboxes";--> statement-breakpoint
ALTER TABLE "mail"."mailboxes" ADD COLUMN "send_limit_hour" integer;--> statement-breakpoint
ALTER TABLE "mail"."mailboxes" ADD COLUMN "send_limit_day" integer;--> statement-breakpoint
ALTER TABLE "mail"."mailboxes" ADD COLUMN "send_blocked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mail"."mailboxes" ADD COLUMN "send_blocked_reason" text;--> statement-breakpoint
ALTER TABLE "mail"."mailboxes" ADD COLUMN "webmail_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mail"."mailboxes" ADD COLUMN "totp_secret_enc" text;--> statement-breakpoint
ALTER TABLE "mail"."mailboxes" ADD COLUMN "totp_enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mail"."app_passwords" ADD CONSTRAINT "app_passwords_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."customer_limits" ADD CONSTRAINT "customer_limits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."ip_blocks" ADD CONSTRAINT "ip_blocks_lifted_by_users_id_fk" FOREIGN KEY ("lifted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."ip_blocks" ADD CONSTRAINT "ip_blocks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."send_limit_hits" ADD CONSTRAINT "send_limit_hits_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mail_app_passwords_lookup_unique" ON "mail"."app_passwords" USING btree ("mailbox_id","lookup");--> statement-breakpoint
CREATE INDEX "mail_auth_failures_ip_at_idx" ON "mail"."auth_failures" USING btree ("ip","at");--> statement-breakpoint
CREATE INDEX "mail_auth_failures_at_idx" ON "mail"."auth_failures" USING btree ("at");--> statement-breakpoint
CREATE INDEX "mail_ip_blocks_ip_idx" ON "mail"."ip_blocks" USING btree ("ip","created_at");--> statement-breakpoint
CREATE INDEX "mail_ip_blocks_expires_idx" ON "mail"."ip_blocks" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "mail_send_limit_hits_at_idx" ON "mail"."send_limit_hits" USING btree ("at");--> statement-breakpoint
CREATE INDEX "mail_send_limit_hits_mailbox_idx" ON "mail"."send_limit_hits" USING btree ("mailbox_id","at");--> statement-breakpoint
CREATE VIEW "mail"."v_ip_blocks" AS (select distinct b.ip from mail.ip_blocks b where b.lifted_at is null and b.expires_at > now());--> statement-breakpoint
CREATE VIEW "mail"."v_send_blocked" AS (select m.address from mail.mailboxes m where m.send_blocked_at is not null);--> statement-breakpoint
CREATE VIEW "mail"."v_mailboxes" AS (select m.address, d.domain, m.local_part, m.password_hash, m.quota_mb, d.domain || '/' || m.local_part || '/' as maildir, m.webmail_only from mail.mailboxes m join mail.domains d on d.id = m.domain_id where m.active and d.active and d.verified_at is not null);--> statement-breakpoint
-- App-wachtwoorden voor Dovecot (passdb 2, dovecot-sql-app.conf.ext): zoekt via `lookup` (sha256-prefix) de ene
-- rij van een actieve mailbox op en geeft de Argon2id-hash terug, die Dovecot zelf controleert. Werkt last_used_at
-- en last_used_ip bij (hoogstens één keer per minuut). SECURITY DEFINER: mail_reader leest de tabel zelf niet.
CREATE OR REPLACE FUNCTION "mail"."app_password_auth"(p_address text, p_password text, p_ip text)
RETURNS TABLE ("user" text, "password" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  k text := left(encode(sha256(convert_to(coalesce(p_password, ''), 'UTF8')), 'hex'), 16);
  r record;
BEGIN
  SELECT a.id, v.address, a.password_hash, a.last_used_at INTO r
    FROM mail.app_passwords a
    JOIN mail.mailboxes m ON m.id = a.mailbox_id
    JOIN mail.v_mailboxes v ON v.address = m.address
   WHERE m.address = lower(p_address) AND a.lookup = k
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF r.last_used_at IS NULL OR r.last_used_at < now() - interval '1 minute' THEN
    UPDATE mail.app_passwords SET last_used_at = now(), last_used_ip = nullif(left(p_ip, 64), '') WHERE id = r.id;
  END IF;
  "user" := r.address;
  "password" := r.password_hash;
  RETURN NEXT;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "mail"."app_password_auth"(text, text, text) FROM PUBLIC;
