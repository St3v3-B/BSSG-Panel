-- Only for deploy/test/mail-stack.sh: imitates the mail schema and views of INTERFACE.md (the real
-- migration lives in packages/db). The test inserts its own rows afterwards.
CREATE SCHEMA mail;

CREATE TABLE mail.domains (
  id serial PRIMARY KEY,
  domain text NOT NULL UNIQUE,
  description text,
  max_mailboxes int NOT NULL DEFAULT 0,
  max_quota_mb int NOT NULL DEFAULT 0,
  dns_status text NOT NULL DEFAULT 'pending',
  dns_checked_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  owner_user_id int,
  -- Ongeverifieerde klantdomeinen (NULL) staan in geen enkele view; de test maakt alleen geverifieerde.
  verified_at timestamptz DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mail.mailboxes (
  id serial PRIMARY KEY,
  domain_id int NOT NULL REFERENCES mail.domains(id) ON DELETE CASCADE,
  local_part text NOT NULL,
  address text NOT NULL UNIQUE,
  name text,
  password_hash text NOT NULL,
  quota_mb int NOT NULL DEFAULT 1024,
  last_login timestamptz,
  active boolean NOT NULL DEFAULT true,
  shared boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  send_blocked_at timestamptz,
  webmail_only boolean NOT NULL DEFAULT false,
  UNIQUE (domain_id, local_part)
);

CREATE TABLE mail.mailbox_members (
  id serial PRIMARY KEY,
  mailbox_id int NOT NULL REFERENCES mail.mailboxes(id) ON DELETE CASCADE,
  member_id int NOT NULL REFERENCES mail.mailboxes(id) ON DELETE CASCADE,
  rights text NOT NULL DEFAULT 'write',
  send_as boolean NOT NULL DEFAULT true,
  UNIQUE (mailbox_id, member_id)
);

CREATE TABLE mail.lists (
  id serial PRIMARY KEY,
  domain_id int NOT NULL REFERENCES mail.domains(id) ON DELETE CASCADE,
  address text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT '',
  members_only boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true
);

CREATE TABLE mail.list_members (
  id serial PRIMARY KEY,
  list_id int NOT NULL REFERENCES mail.lists(id) ON DELETE CASCADE,
  address text NOT NULL,
  UNIQUE (list_id, address)
);

CREATE TABLE mail.imports (
  id serial PRIMARY KEY,
  mailbox_id int NOT NULL REFERENCES mail.mailboxes(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending',
  dest_token_hash text,
  dest_token_expires_at timestamptz
);

CREATE TABLE mail.app_passwords (
  id serial PRIMARY KEY,
  mailbox_id int NOT NULL REFERENCES mail.mailboxes(id) ON DELETE CASCADE,
  name text NOT NULL,
  password_hash text NOT NULL,
  lookup text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  last_used_ip text,
  UNIQUE (mailbox_id, lookup)
);

CREATE TABLE mail.ip_blocks (
  id serial PRIMARY KEY,
  ip text NOT NULL,
  reason text NOT NULL DEFAULT 'manual',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  lifted_at timestamptz
);

CREATE TABLE mail.aliases (
  id serial PRIMARY KEY,
  domain_id int NOT NULL REFERENCES mail.domains(id) ON DELETE CASCADE,
  address text NOT NULL UNIQUE,
  goto text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE VIEW mail.v_domains AS
  SELECT domain FROM mail.domains WHERE active AND verified_at IS NOT NULL;

CREATE VIEW mail.v_mailboxes AS
  SELECT m.address, d.domain, m.local_part, m.password_hash, m.quota_mb,
         d.domain || '/' || m.local_part || '/' AS maildir, m.webmail_only
  FROM mail.mailboxes m JOIN mail.domains d ON d.id = m.domain_id
  WHERE m.active AND d.active AND d.verified_at IS NOT NULL;

CREATE VIEW mail.v_send_blocked AS
  SELECT m.address FROM mail.mailboxes m WHERE m.send_blocked_at IS NOT NULL;

CREATE VIEW mail.v_ip_blocks AS
  SELECT DISTINCT b.ip FROM mail.ip_blocks b WHERE b.lifted_at IS NULL AND b.expires_at > now();

-- Same function as in the migration (packages/db/migrations, app passwords for Dovecot).
CREATE OR REPLACE FUNCTION mail.app_password_auth(p_address text, p_password text, p_ip text)
RETURNS TABLE ("user" text, "password" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  k text := left(encode(sha256(convert_to(coalesce(p_password, ''), 'UTF8')), 'hex'), 16);
  r record;
BEGIN
  SELECT a.id, v.address, a.password_hash, a.last_used_at INTO r
    FROM mail.app_passwords a
    JOIN mail.mailboxes m ON m.id = a.mailbox_id
    JOIN mail.v_mailboxes v ON v.address = m.address
   WHERE m.address = lower(p_address) AND a.lookup = k
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF r.last_used_at IS NULL OR r.last_used_at < now() - interval '1 minute' THEN
    UPDATE mail.app_passwords SET last_used_at = now(), last_used_ip = nullif(left(p_ip, 64), '') WHERE id = r.id;
  END IF;
  "user" := r.address;
  "password" := r.password_hash;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION mail.app_password_auth(text, text, text) FROM PUBLIC;

-- Same definitions as packages/db/schema.ts (lists in v_aliases, members of shared mailboxes in v_senders).
CREATE VIEW mail.v_aliases AS
  SELECT a.address, a.goto
  FROM mail.aliases a JOIN mail.domains d ON d.id = a.domain_id
  WHERE a.active AND d.active AND d.verified_at IS NOT NULL
  UNION ALL
  SELECT l.address, string_agg(lm.address, ',' ORDER BY lm.address) AS goto
  FROM mail.lists l JOIN mail.domains d ON d.id = l.domain_id JOIN mail.list_members lm ON lm.list_id = l.id
  WHERE l.active AND d.active AND d.verified_at IS NOT NULL
  GROUP BY l.address;

CREATE VIEW mail.v_senders AS
  SELECT address AS sender, address AS login FROM mail.v_mailboxes
  UNION
  SELECT a.address AS sender, mb.address AS login
  FROM mail.aliases a
  CROSS JOIN LATERAL unnest(string_to_array(a.goto, ',')) AS g(target)
  JOIN mail.v_mailboxes mb ON mb.address = lower(trim(g.target))
  WHERE a.active AND a.address NOT LIKE '@%'
  UNION
  SELECT s.address AS sender, mb.address AS login
  FROM mail.mailbox_members mm JOIN mail.v_mailboxes s ON s.address = (SELECT address FROM mail.mailboxes WHERE id = mm.mailbox_id)
  JOIN mail.v_mailboxes mb ON mb.address = (SELECT address FROM mail.mailboxes WHERE id = mm.member_id)
  WHERE mm.send_as;

CREATE VIEW mail.v_import_logins AS
  SELECT m.address, '{SHA256.HEX}' || i.dest_token_hash AS password
  FROM mail.imports i JOIN mail.mailboxes m ON m.id = i.mailbox_id AND m.active
  JOIN mail.domains d ON d.id = m.domain_id AND d.active AND d.verified_at IS NOT NULL
  WHERE i.status = 'running' AND i.dest_token_hash IS NOT NULL AND i.dest_token_expires_at > now();

CREATE VIEW mail.v_display_names AS
  SELECT m.address, btrim(m.name) AS name
  FROM mail.mailboxes m JOIN mail.domains d ON d.id = m.domain_id
  WHERE m.active AND d.active AND d.verified_at IS NOT NULL AND btrim(coalesce(m.name, '')) <> '';

CREATE ROLE mail_reader LOGIN PASSWORD 'replaced-by-the-test';
GRANT USAGE ON SCHEMA mail TO mail_reader;
GRANT SELECT ON mail.v_domains, mail.v_mailboxes, mail.v_aliases, mail.v_senders, mail.v_display_names, mail.v_send_blocked, mail.v_ip_blocks, mail.v_import_logins TO mail_reader;
GRANT EXECUTE ON FUNCTION mail.app_password_auth(text, text, text) TO mail_reader;
