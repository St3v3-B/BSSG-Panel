CREATE TABLE "mail"."domain_admins" (
	"domain_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"permissions" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "domain_admins_domain_id_user_id_pk" PRIMARY KEY("domain_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "activity_log" ADD COLUMN "mail_domain_id" integer;--> statement-breakpoint
ALTER TABLE "mail"."domain_admins" ADD CONSTRAINT "domain_admins_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "mail"."domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."domain_admins" ADD CONSTRAINT "domain_admins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."domain_admins" ADD CONSTRAINT "domain_admins_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_domain_admins_user_idx" ON "mail"."domain_admins" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "activity_mail_domain_idx" ON "activity_log" USING btree ("mail_domain_id","id") WHERE "activity_log"."mail_domain_id" is not null;