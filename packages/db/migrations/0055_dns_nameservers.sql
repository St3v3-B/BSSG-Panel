CREATE TABLE "dns_nameservers" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "dns_nameservers_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"hostname" text NOT NULL,
	"ipv4" text,
	"ipv6" text,
	"role" text NOT NULL,
	"node_id" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"tsig_key_name" text,
	"tsig_algorithm" text DEFAULT 'hmac-sha256' NOT NULL,
	"tsig_key_enc" text,
	"tsig_rotated_at" timestamp with time zone,
	"last_serial" bigint,
	"health" text DEFAULT 'unknown' NOT NULL,
	"status" jsonb,
	"port_check" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dns_nameservers_hostname_unique" UNIQUE("hostname"),
	CONSTRAINT "dns_nameservers_node_id_unique" UNIQUE("node_id"),
	CONSTRAINT "dns_nameservers_role" CHECK ("dns_nameservers"."role" in ('primary', 'secondary'))
);
--> statement-breakpoint
ALTER TABLE "dns_nameservers" ADD CONSTRAINT "dns_nameservers_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;