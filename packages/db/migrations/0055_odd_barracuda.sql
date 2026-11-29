CREATE TABLE "dns_managed_records" (
	"zone_id" integer NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"content" text NOT NULL,
	"source" text NOT NULL,
	"ref" text,
	"ttl" integer DEFAULT 60 NOT NULL,
	"adopted" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dns_managed_records_zone_id_name_type_content_pk" PRIMARY KEY("zone_id","name","type","content")
);
--> statement-breakpoint
CREATE TABLE "dns_nameservers" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "dns_nameservers_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"hostname" text NOT NULL,
	"ipv4" text,
	"ipv6" text,
	"role" text NOT NULL,
	"node_id" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"tsig_key_name" text,
	"tsig_algorithm" text DEFAULT 'hmac-sha256' NOT NULL,
	"tsig_key_enc" text,
	"last_serials" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"health" text DEFAULT 'unknown' NOT NULL,
	"health_detail" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dns_nameservers_hostname_unique" UNIQUE("hostname"),
	CONSTRAINT "dns_nameservers_node_id_unique" UNIQUE("node_id"),
	CONSTRAINT "dns_nameservers_role" CHECK ("dns_nameservers"."role" in ('primary', 'secondary'))
);
--> statement-breakpoint
CREATE TABLE "dns_zones" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "dns_zones_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"owner_user_id" integer NOT NULL,
	"default_ttl" integer DEFAULT 60 NOT NULL,
	"dnssec" boolean DEFAULT true NOT NULL,
	"verified_at" timestamp with time zone,
	"verify_check" jsonb,
	"conflicts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_check" jsonb,
	"last_checked_at" timestamp with time zone,
	"synced_at" timestamp with time zone,
	"sync_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dns_zones_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "activity_log" ADD COLUMN "dns_zone_id" integer;--> statement-breakpoint
ALTER TABLE "dns_managed_records" ADD CONSTRAINT "dns_managed_records_zone_id_dns_zones_id_fk" FOREIGN KEY ("zone_id") REFERENCES "public"."dns_zones"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dns_nameservers" ADD CONSTRAINT "dns_nameservers_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dns_zones" ADD CONSTRAINT "dns_zones_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dns_nameservers_one_primary" ON "dns_nameservers" USING btree ("role") WHERE "dns_nameservers"."role" = 'primary';--> statement-breakpoint
CREATE INDEX "dns_zones_owner_idx" ON "dns_zones" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "activity_dns_zone_idx" ON "activity_log" USING btree ("dns_zone_id","id") WHERE "activity_log"."dns_zone_id" is not null;