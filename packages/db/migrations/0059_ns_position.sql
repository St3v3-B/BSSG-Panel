ALTER TABLE "dns_nameservers" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "dns_nameservers" AS d SET "position" = o.rn FROM (SELECT "id", row_number() OVER (ORDER BY ("role" <> 'primary'), "hostname") - 1 AS rn FROM "dns_nameservers") AS o WHERE d."id" = o."id";
