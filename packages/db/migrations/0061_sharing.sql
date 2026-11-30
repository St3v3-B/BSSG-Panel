CREATE TABLE "dns_zone_members" (
	"zone_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"role" text NOT NULL,
	"added_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dns_zone_members_zone_id_user_id_pk" PRIMARY KEY("zone_id","user_id"),
	CONSTRAINT "dns_zone_members_role" CHECK ("dns_zone_members"."role" in ('manage', 'read', 'mail'))
);
--> statement-breakpoint
CREATE TABLE "resource_invites" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "resource_invites_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"server_id" integer,
	"dns_zone_id" integer,
	"email" text NOT NULL,
	"permissions" text[] DEFAULT '{}'::text[] NOT NULL,
	"dns_role" text,
	"token_hash" text NOT NULL,
	"invited_by" integer,
	"expires_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"accepted_by" integer,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resource_invites_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "resource_invites_kind" CHECK (("resource_invites"."kind" = 'server' and "resource_invites"."server_id" is not null and "resource_invites"."dns_zone_id" is null) or ("resource_invites"."kind" = 'dns_zone' and "resource_invites"."dns_zone_id" is not null and "resource_invites"."server_id" is null and "resource_invites"."dns_role" in ('manage', 'read', 'mail')))
);
--> statement-breakpoint
ALTER TABLE "dns_zone_members" ADD CONSTRAINT "dns_zone_members_zone_id_dns_zones_id_fk" FOREIGN KEY ("zone_id") REFERENCES "public"."dns_zones"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dns_zone_members" ADD CONSTRAINT "dns_zone_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dns_zone_members" ADD CONSTRAINT "dns_zone_members_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_invites" ADD CONSTRAINT "resource_invites_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_invites" ADD CONSTRAINT "resource_invites_dns_zone_id_dns_zones_id_fk" FOREIGN KEY ("dns_zone_id") REFERENCES "public"."dns_zones"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_invites" ADD CONSTRAINT "resource_invites_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_invites" ADD CONSTRAINT "resource_invites_accepted_by_users_id_fk" FOREIGN KEY ("accepted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dns_zone_members_user_idx" ON "dns_zone_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "resource_invites_open_server" ON "resource_invites" USING btree ("server_id","email") WHERE "resource_invites"."accepted_at" is null and "resource_invites"."revoked_at" is null and "resource_invites"."server_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "resource_invites_open_zone" ON "resource_invites" USING btree ("dns_zone_id","email") WHERE "resource_invites"."accepted_at" is null and "resource_invites"."revoked_at" is null and "resource_invites"."dns_zone_id" is not null;--> statement-breakpoint
CREATE INDEX "resource_invites_email_idx" ON "resource_invites" USING btree ("email");