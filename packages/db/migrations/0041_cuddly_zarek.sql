CREATE TABLE "mail"."quarantine" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."quarantine_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"queue_id" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"sender" text DEFAULT '' NOT NULL,
	"from_header" text,
	"recipients" text[] DEFAULT '{}'::text[] NOT NULL,
	"rcpt_domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"subject" text,
	"message_id" text,
	"size" bigint DEFAULT 0 NOT NULL,
	"reason" text DEFAULT 'other' NOT NULL,
	"score" real,
	"symbols" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"virus" text,
	"status" text DEFAULT 'held' NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail"."quarantine_allow" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."quarantine_allow_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"domain_id" integer NOT NULL,
	"sender" text NOT NULL,
	"created_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail"."trace_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."trace_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"message_id" integer NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"queue_id" text,
	"recipient" text,
	"relay" text,
	"dsn" text,
	"detail" text
);
--> statement-breakpoint
CREATE TABLE "mail"."trace_messages" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail"."trace_messages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"queue_id" text,
	"message_id" text,
	"sender" text DEFAULT '' NOT NULL,
	"sender_domain" text,
	"recipients" text[] DEFAULT '{}'::text[] NOT NULL,
	"rcpt_domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"subject" text,
	"size" bigint,
	"direction" text DEFAULT 'in' NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"spam_action" text,
	"spam_score" real,
	"symbols" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"client" text,
	"counted" text,
	"closed" boolean DEFAULT false NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail"."trace_stats" (
	"bucket" timestamp with time zone NOT NULL,
	"domain" text NOT NULL,
	"category" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "trace_stats_bucket_domain_category_pk" PRIMARY KEY("bucket","domain","category")
);
--> statement-breakpoint
ALTER TABLE "mail"."quarantine" ADD CONSTRAINT "quarantine_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."quarantine_allow" ADD CONSTRAINT "quarantine_allow_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "mail"."domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."quarantine_allow" ADD CONSTRAINT "quarantine_allow_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail"."trace_events" ADD CONSTRAINT "trace_events_message_id_trace_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "mail"."trace_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mail_quarantine_held_queue_unique" ON "mail"."quarantine" USING btree ("queue_id") WHERE status = 'held';--> statement-breakpoint
CREATE INDEX "mail_quarantine_received_idx" ON "mail"."quarantine" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "mail_quarantine_rcpt_domains_idx" ON "mail"."quarantine" USING gin ("rcpt_domains");--> statement-breakpoint
CREATE UNIQUE INDEX "mail_quarantine_allow_unique" ON "mail"."quarantine_allow" USING btree ("domain_id","sender");--> statement-breakpoint
CREATE INDEX "mail_trace_events_message_idx" ON "mail"."trace_events" USING btree ("message_id","at");--> statement-breakpoint
CREATE INDEX "mail_trace_queue_idx" ON "mail"."trace_messages" USING btree ("queue_id");--> statement-breakpoint
CREATE INDEX "mail_trace_first_seen_idx" ON "mail"."trace_messages" USING btree ("first_seen");--> statement-breakpoint
CREATE INDEX "mail_trace_message_id_idx" ON "mail"."trace_messages" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "mail_trace_rcpt_domains_idx" ON "mail"."trace_messages" USING gin ("rcpt_domains");--> statement-breakpoint
CREATE INDEX "mail_trace_sender_domain_idx" ON "mail"."trace_messages" USING btree ("sender_domain");