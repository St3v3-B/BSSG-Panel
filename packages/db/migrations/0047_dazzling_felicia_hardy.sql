CREATE TABLE "mail"."backup_items" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."backup_items_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"backup_id" integer NOT NULL,
	"mailbox_id" integer,
	"address" text NOT NULL,
	"key" text NOT NULL,
	"sha256" text,
	"size_bytes" bigint,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"restore_status" text,
	"restore_folder" text,
	"restore_error" text,
	"restored_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "mail"."backup_policies" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."backup_policies_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"domain_id" integer,
	"owner_user_id" integer,
	"s3_target_id" integer,
	"cron" text NOT NULL,
	"keep" integer DEFAULT 7 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"last_result" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mail_backup_policies_scope" CHECK ((domain_id is null) <> (owner_user_id is null))
);
--> statement-breakpoint
CREATE TABLE "mail"."backups" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."backups_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"policy_id" integer,
	"domain_id" integer,
	"domain" text,
	"owner_user_id" integer,
	"s3_target_id" integer,
	"name" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"size_bytes" bigint,
	"error" text,
	"created_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "mail"."imports" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."imports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"mailbox_id" integer NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 993 NOT NULL,
	"security" text DEFAULT 'ssl' NOT NULL,
	"username" text NOT NULL,
	"password_enc" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"messages_total" integer,
	"messages_transferred" integer DEFAULT 0 NOT NULL,
	"messages_skipped" integer DEFAULT 0 NOT NULL,
	"bytes_transferred" bigint DEFAULT 0 NOT NULL,
	"folders_total" integer,
	"folders_done" integer DEFAULT 0 NOT NULL,
	"log" text DEFAULT '' NOT NULL,
	"error" text,
	"runs" integer DEFAULT 0 NOT NULL,
	"dest_token_hash" text,
	"dest_token_expires_at" timestamp with time zone,
	"created_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "mail"."list_members" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."list_members_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"list_id" integer NOT NULL,
	"address" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail"."lists" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."lists_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"domain_id" integer NOT NULL,
	"address" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"members_only" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lists_address_unique" UNIQUE("address")
);
--> statement-breakpoint
CREATE TABLE "mail"."mailbox_members" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."mailbox_members_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"mailbox_id" integer NOT NULL,
	"member_id" integer NOT NULL,
	"rights" text DEFAULT 'write' NOT NULL,
	"send_as" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail"."tls_reports" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."tls_reports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"domain_id" integer NOT NULL,
	"domain" text NOT NULL,
	"org_name" text NOT NULL,
	"contact_info" text,
	"report_id" text NOT NULL,
	"begin_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"success_count" bigint DEFAULT 0 NOT NULL,
	"failure_count" bigint DEFAULT 0 NOT NULL,
	"policies" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP VIEW "mail"."v_aliases";--> statement-breakpoint
DROP VIEW "mail"."v_senders";--> statement-breakpoint
ALTER TABLE "mail"."domains" ADD COLUMN "mta_sts_mode" text DEFAULT 'testing' NOT NULL;--> statement-breakpoint
ALTER TABLE "mail"."mailboxes" ADD COLUMN "shared" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD CONSTRAINT "backup_items_backup_id_backups_id_fk" FOREIGN KEY ("backup_id") REFERENCES "mail"."backups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backup_items" ADD CONSTRAINT "backup_items_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backup_policies" ADD CONSTRAINT "backup_policies_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "mail"."domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backup_policies" ADD CONSTRAINT "backup_policies_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backup_policies" ADD CONSTRAINT "backup_policies_s3_target_id_s3_targets_id_fk" FOREIGN KEY ("s3_target_id") REFERENCES "public"."s3_targets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backups" ADD CONSTRAINT "backups_policy_id_backup_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "mail"."backup_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backups" ADD CONSTRAINT "backups_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "mail"."domains"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backups" ADD CONSTRAINT "backups_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backups" ADD CONSTRAINT "backups_s3_target_id_s3_targets_id_fk" FOREIGN KEY ("s3_target_id") REFERENCES "public"."s3_targets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."backups" ADD CONSTRAINT "backups_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."imports" ADD CONSTRAINT "imports_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."imports" ADD CONSTRAINT "imports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."list_members" ADD CONSTRAINT "list_members_list_id_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "mail"."lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."lists" ADD CONSTRAINT "lists_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "mail"."domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."mailbox_members" ADD CONSTRAINT "mailbox_members_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."mailbox_members" ADD CONSTRAINT "mailbox_members_member_id_mailboxes_id_fk" FOREIGN KEY ("member_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."tls_reports" ADD CONSTRAINT "tls_reports_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "mail"."domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_backup_items_backup_idx" ON "mail"."backup_items" USING btree ("backup_id");--> statement-breakpoint
CREATE INDEX "mail_backup_items_address_idx" ON "mail"."backup_items" USING btree ("address");--> statement-breakpoint
CREATE INDEX "mail_backups_domain_idx" ON "mail"."backups" USING btree ("domain_id");--> statement-breakpoint
CREATE INDEX "mail_backups_owner_idx" ON "mail"."backups" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "mail_backups_policy_idx" ON "mail"."backups" USING btree ("policy_id");--> statement-breakpoint
CREATE INDEX "mail_imports_mailbox_idx" ON "mail"."imports" USING btree ("mailbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mail_imports_one_running" ON "mail"."imports" USING btree ("mailbox_id") WHERE status in ('pending', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX "mail_list_members_unique" ON "mail"."list_members" USING btree ("list_id","address");--> statement-breakpoint
CREATE INDEX "mail_lists_domain_idx" ON "mail"."lists" USING btree ("domain_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mail_mailbox_members_unique" ON "mail"."mailbox_members" USING btree ("mailbox_id","member_id");--> statement-breakpoint
CREATE INDEX "mail_mailbox_members_member_idx" ON "mail"."mailbox_members" USING btree ("member_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mail_tls_reports_org_report_unique" ON "mail"."tls_reports" USING btree ("org_name","report_id");--> statement-breakpoint
CREATE INDEX "mail_tls_reports_domain_begin_idx" ON "mail"."tls_reports" USING btree ("domain_id","begin_at");--> statement-breakpoint
CREATE INDEX "mail_tls_reports_end_idx" ON "mail"."tls_reports" USING btree ("end_at");--> statement-breakpoint
CREATE VIEW "mail"."v_import_logins" AS (select m.address, '{SHA256.HEX}' || i.dest_token_hash as password from mail.imports i join mail.mailboxes m on m.id = i.mailbox_id and m.active join mail.domains d on d.id = m.domain_id and d.active and d.verified_at is not null where i.status = 'running' and i.dest_token_hash is not null and i.dest_token_expires_at > now());--> statement-breakpoint
CREATE VIEW "mail"."v_aliases" AS (select a.address, a.goto from mail.aliases a join mail.domains d on d.id = a.domain_id where a.active and d.active and d.verified_at is not null union all select l.address, string_agg(lm.address, ',' order by lm.address) as goto from mail.lists l join mail.domains d on d.id = l.domain_id join mail.list_members lm on lm.list_id = l.id where l.active and d.active and d.verified_at is not null group by l.address);--> statement-breakpoint
CREATE VIEW "mail"."v_senders" AS (select m.address as sender, m.address as login from mail.mailboxes m join mail.domains d on d.id = m.domain_id where m.active and d.active and d.verified_at is not null union select a.address as sender, mb.address as login from mail.aliases a join mail.domains d on d.id = a.domain_id cross join lateral unnest(string_to_array(a.goto, ',')) as g(target) join mail.mailboxes mb on mb.address = lower(trim(g.target)) and mb.active join mail.domains md on md.id = mb.domain_id and md.active and md.verified_at is not null where a.active and d.active and d.verified_at is not null and a.address not like '@%' union select s.address as sender, mb.address as login from mail.mailbox_members mm join mail.mailboxes s on s.id = mm.mailbox_id and s.active join mail.domains sd on sd.id = s.domain_id and sd.active and sd.verified_at is not null join mail.mailboxes mb on mb.id = mm.member_id and mb.active join mail.domains md on md.id = mb.domain_id and md.active and md.verified_at is not null where mm.send_as);