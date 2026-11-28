ALTER TABLE "users" DROP CONSTRAINT "users_discord_or_emergency";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "is_admin" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_discord_or_emergency" CHECK ("users"."discord_id" is not null or "users"."is_emergency" or "users"."login_username" is not null);