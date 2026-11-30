CREATE TABLE "plan_items" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "plan_items_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"plan_id" integer NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"type" "server_type" NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"template_ids" jsonb NOT NULL,
	"node_ids" jsonb,
	"ram_mb" integer NOT NULL,
	"cpu_pct" integer NOT NULL,
	"disk_mb" integer NOT NULL,
	"max_databases" integer DEFAULT 0 NOT NULL,
	"max_backups" integer DEFAULT 0 NOT NULL,
	"allocations" integer DEFAULT 1 NOT NULL,
	"quantity" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "plan_items_quantity" CHECK ("plan_items"."quantity" between 1 and 20)
);
--> statement-breakpoint
CREATE TABLE "subscription_servers" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "subscription_servers_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"subscription_id" integer NOT NULL,
	"plan_item_id" integer,
	"slot" integer DEFAULT 0 NOT NULL,
	"type" "server_type" NOT NULL,
	"server_id" integer,
	"template_id" integer,
	"name" text NOT NULL,
	"variables" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"provisioned_at" timestamp with time zone,
	"last_error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscription_servers_server_id_unique" UNIQUE("server_id")
);
--> statement-breakpoint
ALTER TABLE "subscriptions" DROP CONSTRAINT "subscriptions_server_id_unique";--> statement-breakpoint
ALTER TABLE "subscriptions" DROP CONSTRAINT "subscriptions_server_id_servers_id_fk";
--> statement-breakpoint
ALTER TABLE "plan_items" ADD CONSTRAINT "plan_items_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_servers" ADD CONSTRAINT "subscription_servers_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_servers" ADD CONSTRAINT "subscription_servers_plan_item_id_plan_items_id_fk" FOREIGN KEY ("plan_item_id") REFERENCES "public"."plan_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_servers" ADD CONSTRAINT "subscription_servers_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_servers" ADD CONSTRAINT "subscription_servers_template_id_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."templates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plan_items_plan_idx" ON "plan_items" USING btree ("plan_id","position");--> statement-breakpoint
CREATE INDEX "subscription_servers_sub_idx" ON "subscription_servers" USING btree ("subscription_id");--> statement-breakpoint
CREATE INDEX "subscription_servers_item_idx" ON "subscription_servers" USING btree ("plan_item_id");--> statement-breakpoint
-- Elk bestaand pakket wordt één onderdeel met zijn huidige type en limieten (aantal 1).
INSERT INTO "plan_items" ("plan_id", "position", "type", "label", "template_ids", "node_ids", "ram_mb", "cpu_pct", "disk_mb", "max_databases", "max_backups", "allocations", "quantity")
SELECT "id", 0, "type", '', "template_ids", "node_ids", "ram_mb", "cpu_pct", "disk_mb", "max_databases", "max_backups", "allocations", 1 FROM "plans" ORDER BY "id";--> statement-breakpoint
-- Elk bestaand abonnement krijgt één serverplek bij dat onderdeel. Server al weg: plek "verwijderd" (provisioned_at gezet, server_id null).
INSERT INTO "subscription_servers" ("subscription_id", "plan_item_id", "slot", "type", "server_id", "template_id", "name", "variables", "provisioned_at", "created_at")
SELECT s."id", pi."id", 0, p."type", s."server_id", srv."template_id", coalesce(srv."name", p."name"), '{}'::jsonb, s."created_at", s."created_at"
FROM "subscriptions" s
JOIN "plans" p ON p."id" = s."plan_id"
JOIN "plan_items" pi ON pi."plan_id" = p."id"
LEFT JOIN "servers" srv ON srv."id" = s."server_id"
ORDER BY s."id";--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "type";--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "template_ids";--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "node_ids";--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "ram_mb";--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "cpu_pct";--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "disk_mb";--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "max_databases";--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "max_backups";--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "allocations";--> statement-breakpoint
ALTER TABLE "subscriptions" DROP COLUMN "server_id";