CREATE TABLE "restart_countdowns" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "restart_countdowns_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"server_id" integer NOT NULL,
	"schedule_id" integer,
	"restart_at" timestamp with time zone NOT NULL,
	"warnings" jsonb NOT NULL,
	"sent" integer DEFAULT 0 NOT NULL,
	"message" text,
	"language" text DEFAULT 'nl' NOT NULL,
	"only_with_players" boolean DEFAULT true NOT NULL,
	"started_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "restart_countdowns_server_id_unique" UNIQUE("server_id")
);
--> statement-breakpoint
CREATE TABLE "server_bluemap" (
	"server_id" integer PRIMARY KEY NOT NULL,
	"domain_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "read_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "countdown" jsonb;--> statement-breakpoint
ALTER TABLE "restart_countdowns" ADD CONSTRAINT "restart_countdowns_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restart_countdowns" ADD CONSTRAINT "restart_countdowns_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restart_countdowns" ADD CONSTRAINT "restart_countdowns_started_by_users_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_bluemap" ADD CONSTRAINT "server_bluemap_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_bluemap" ADD CONSTRAINT "server_bluemap_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE set null ON UPDATE no action;