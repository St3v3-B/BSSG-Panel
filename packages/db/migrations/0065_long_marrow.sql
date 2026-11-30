CREATE TABLE "mail_cloudflare_records" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail_cloudflare_records_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"provider_id" integer NOT NULL,
	"zone_id" text NOT NULL,
	"zone_name" text NOT NULL,
	"record_id" text NOT NULL,
	"domain" text,
	"ref" text NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"content" text NOT NULL,
	"adopted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail"."domains" ADD COLUMN "dns_auto" jsonb;--> statement-breakpoint
ALTER TABLE "mail_cloudflare_records" ADD CONSTRAINT "mail_cloudflare_records_provider_id_dns_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."dns_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mail_cloudflare_records_record_uq" ON "mail_cloudflare_records" USING btree ("provider_id","record_id");--> statement-breakpoint
CREATE INDEX "mail_cloudflare_records_domain_idx" ON "mail_cloudflare_records" USING btree ("domain");