CREATE TABLE "mail"."dmarc_records" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."dmarc_records_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"dmarc_report_id" integer NOT NULL,
	"source_ip" text NOT NULL,
	"count" bigint NOT NULL,
	"disposition" text NOT NULL,
	"dkim_aligned" boolean NOT NULL,
	"spf_aligned" boolean NOT NULL,
	"header_from" text NOT NULL,
	"envelope_from" text,
	"dkim_domain" text,
	"dkim_selector" text,
	"dkim_result" text,
	"spf_domain" text,
	"spf_result" text,
	"reasons" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail"."dmarc_reports" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."dmarc_reports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"domain_id" integer NOT NULL,
	"domain" text NOT NULL,
	"org_name" text NOT NULL,
	"org_email" text,
	"report_id" text NOT NULL,
	"begin_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"policy_p" text NOT NULL,
	"policy_sp" text,
	"policy_adkim" text,
	"policy_aspf" text,
	"policy_pct" integer,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"messages" bigint DEFAULT 0 NOT NULL,
	"passed" bigint DEFAULT 0 NOT NULL,
	"dkim_aligned" bigint DEFAULT 0 NOT NULL,
	"spf_aligned" bigint DEFAULT 0 NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail"."dmarc_records" ADD CONSTRAINT "dmarc_records_dmarc_report_id_dmarc_reports_id_fk" FOREIGN KEY ("dmarc_report_id") REFERENCES "mail"."dmarc_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."dmarc_reports" ADD CONSTRAINT "dmarc_reports_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "mail"."domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_dmarc_records_report_idx" ON "mail"."dmarc_records" USING btree ("dmarc_report_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mail_dmarc_reports_org_report_unique" ON "mail"."dmarc_reports" USING btree ("org_name","report_id");--> statement-breakpoint
CREATE INDEX "mail_dmarc_reports_domain_begin_idx" ON "mail"."dmarc_reports" USING btree ("domain_id","begin_at");--> statement-breakpoint
CREATE INDEX "mail_dmarc_reports_end_idx" ON "mail"."dmarc_reports" USING btree ("end_at");