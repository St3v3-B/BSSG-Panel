ALTER TABLE "nodes" ADD COLUMN "role" text DEFAULT 'full' NOT NULL;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_role" CHECK ("nodes"."role" in ('full', 'dns'));