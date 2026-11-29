CREATE TABLE "user_tours" (
	"user_id" integer NOT NULL,
	"tour" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_tours_user_id_tour_pk" PRIMARY KEY("user_id","tour"),
	CONSTRAINT "user_tours_tour" CHECK ("user_tours"."tour" in ('user', 'admin')),
	CONSTRAINT "user_tours_status" CHECK ("user_tours"."status" in ('completed', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "user_tours" ADD CONSTRAINT "user_tours_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;