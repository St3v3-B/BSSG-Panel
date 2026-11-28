CREATE TABLE "mail"."webmail_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mailbox_id" integer NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ip" text,
	"user_agent" text,
	CONSTRAINT "webmail_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "mail"."webmail_settings" (
	"mailbox_id" integer PRIMARY KEY NOT NULL,
	"signatures" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"theme" text DEFAULT 'system' NOT NULL,
	"density" text DEFAULT 'comfortable' NOT NULL,
	"locale" text,
	"conversation_view" boolean DEFAULT true NOT NULL,
	"default_identity" text,
	"external_images_allowlist" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail"."webmail_sessions" ADD CONSTRAINT "webmail_sessions_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."webmail_settings" ADD CONSTRAINT "webmail_settings_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "mail"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_webmail_sessions_mailbox_idx" ON "mail"."webmail_sessions" USING btree ("mailbox_id");--> statement-breakpoint
CREATE INDEX "mail_webmail_sessions_expires_idx" ON "mail"."webmail_sessions" USING btree ("expires_at");