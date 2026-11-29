CREATE TABLE "mail"."owner_access" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"has_mail" boolean NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail"."owner_access" ADD CONSTRAINT "owner_access_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;