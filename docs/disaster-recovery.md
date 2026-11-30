# Disaster recovery

A **panel backup** is one encrypted file with everything needed to bring the panel back on a new machine with one command.
Make them automatically to a backup location outside the machine, keep the **recovery key** somewhere else, and a broken
machine costs you an hour instead of your customers.

- [What is in a panel backup](#what-is-in-a-panel-backup)
- [The recovery key](#the-recovery-key)
- [Making panel backups](#making-panel-backups)
- [Machine broken, what now?](#machine-broken-what-now)
- [Restore options](#restore-options)
- [Testing your backups](#testing-your-backups)
- [How it works](#how-it-works)

## What is in a panel backup

| In the backup | Why |
|---|---|
| PostgreSQL dump of the panel database (`pg_dump`) | users, servers, domains, settings, the list of server backups, mail accounts |
| `/etc/panel/panel.env` | all secrets, among them `PANEL_ENCRYPTION_KEY`: without it the encrypted columns in the database (TOTP, keys, passwords of backup locations) are useless |
| The daemon state (`/var/lib/panel/state`) | routes, server specs, the SFTP host key (so SFTP clients do not warn), TLS state, relay settings |
| All customer MariaDB databases (`mariadb-dump --single-transaction`) and their users with their passwords | websites keep working with their existing database password |
| Caddy data (`panel-caddy-data`) | certificates, so no new Let's Encrypt round is needed |
| Mail (when the mail module is on) | mailboxes (`panel-vmail`), DKIM keys, Rspamd data and its Redis (spam learning), calendars and contacts (Radicale); the Postfix queue only when you tick it |
| `server-backups.json`, `dns.json` | the restore plan: the latest backup of every server and the domains whose DNS must point to the new machine |

**Not in a panel backup: the files of game servers and websites** (`/var/lib/panel/volumes`). Worlds, plugins and website files are
restored from the [server backups](backups.md). The restore prints the latest server backup of every server (and which servers have
none), so after a restore you know exactly what to restore next. Make sure every server that matters has scheduled server backups.

Also not included, because they are rebuilt by themselves: the panel's Redis (caches and queues), ClamAV signatures and the Caddy
config autosave. Remote nodes keep their own data; they reconnect to the restored panel with their existing tokens.

## The recovery key

Every panel backup is encrypted with [age](https://age-encryption.org) (X25519). The panel only stores the **public** half; it can make
backups, but it cannot open them. The **recovery key** (`AGE-SECRET-KEY-1…`) is shown once, when you make it, in **Admin, Backups, Disaster
recovery**. Copy it or download it as a file and keep it outside this machine: a password manager, a printed copy in a safe, both.

> **Without the recovery key a panel backup cannot be restored.** Not by you, not by anyone else. If the machine dies and the key was only
> on that machine, the backups are worthless.

- **New key**: *Make a new key* replaces it. New backups need the new key; older backups still need the old key, so keep the old key
  as long as you keep those backups. Every backup shows the fingerprint of the key it needs.
- **Check a key**: paste a key under *Check a key* to see whether it opens new backups (the key is not stored).
- On the command line: `sudo deploy/panel-backup.sh --new-key` makes a key, prints it once and stores its public half in the panel.

The archive is a normal age file: with the key you can also inspect it without the panel:
`age -d -i key.txt panel-backup-….tar.zst.age | zstd -d | tar -t`.

## Making panel backups

### From the panel

**Admin, Backups, Disaster recovery**:

1. *Make recovery key* and store the key (see above).
2. Under *Schedule and retention*: tick *Make a panel backup automatically*, choose the schedule (cron, `Europe/Amsterdam`, default
   every night at 03:30), the backup location (S3, SFTP, FTP or SMB from **Admin, Backups, Storage locations**; default: the default location of
   this node) and how many to keep. Older panel backups are deleted from the location when a new one completes.
3. *Make panel backup now* for one right away. A failed scheduled backup is reported like a failed server backup (admin notifications).

Every completed backup shows its contents, its SHA-256 and MD5 (each with a copy button) and a ready-to-copy **restore command** for a
new machine (with `--sha256` and `--md5`). Write down where your backups are; the panel is gone when you need them.

The objects are `panel-backups/panel-backup-<time>-<id>.tar.zst.age` with `….sha256` and `….md5` next to them, in the format of
`sha256sum` and `md5sum` (so `md5sum -c panel-backup-….tar.zst.age.md5` works in that folder). SHA-256 is the primary check; MD5 is an
extra one for tools and storage that know MD5 (NAS software, the S3 ETag). On S3 the archive also carries `x-amz-meta-md5`.

### From the shell

```bash
sudo deploy/panel-backup.sh                         # to /var/backups/panel, with the recovery key set in the panel
sudo deploy/panel-backup.sh --to /mnt/usb --keep 7  # another directory, keep the 7 newest
sudo deploy/panel-backup.sh --new-key               # make (and show once) a new recovery key first
sudo deploy/panel-backup.sh --postfix-spool         # include the Postfix queue
```

Copy the file (and its `.sha256` and `.md5`) off the machine afterwards. A cron job works too:
`30 3 * * * root /opt/harbor-panel/deploy/panel-backup.sh --keep 7 && rclone copy /var/backups/panel offsite:panel`.

The backup is made live: PostgreSQL with `pg_dump` and MariaDB with `mariadb-dump --single-transaction` inside their containers, volumes
through a short-lived container with read-only mounts and no network. Mail keeps flowing. Everything is first collected in
`/var/lib/panel/tmp` (mode 700, removed afterwards), so you need free space of roughly the size of the mail and the databases.

## Machine broken, what now?

You need: a new Linux machine (Debian or Ubuntu, root), **the recovery key**, and **where the panel backup is** (a file, or the
backup location with its login). The newest panel backup and its SHA-256 are in your offsite location and in the last restore command
you copied from the panel.

1. **New machine.** Install a fresh Debian/Ubuntu. If you can, give it the old IP address (many hosting providers can move a
   failover IP); then no DNS has to change.
2. **Restore with one command** (as root). From a backup location, with the restore command from the panel, for example:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh \
     | sudo DR_PASSWORD='…' DR_SFTP_HOST_KEY='ssh-ed25519 AAAA…' bash -s -- \
       --restore 'sftp://backup@nas.example.com:2222//srv/dr/panel-backups/panel-backup-20261129-033000-42.tar.zst.age' \
       --sha256 3f1c… --md5 9e10…
   ```

   Or from a file you copied to the machine:

   ```bash
   sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh)" get.sh --restore /root/panel-backup-….tar.zst.age
   ```

   `get.sh` installs Docker and the checkout, then asks for the recovery key (it is not shown while you type), downloads the backup,
   checks the SHA-256 and MD5, decrypts it, checks every file in it, and restores in this order: `panel.env`, daemon state, certificates and
   mail volumes, PostgreSQL and MariaDB (before the panel starts; migrations run when it starts), then the normal installer starts the
   daemon and the rest of the stack with the restored values.
3. **DNS.** If the IP address changed the restore says so and lists the records to change: the panel and node domains, the mail
   host name (plus its PTR record at your provider and SPF records with the old `ip4:`), and every website and game domain on this
   machine. Domains managed through a DNS provider in the panel can be updated with *Apply DNS*. If `NODE_PUBLIC_IP` was set, change it in
   `/etc/panel/panel.env` and run `sudo deploy/install.sh --non-interactive`.
4. **Log in** at `https://<panel domain>` as before (same accounts, same 2FA, same passkeys).
5. **Restore the servers.** The restore printed the latest server backup per server. In the panel open each server, **Backups**, and
   restore the newest backup. Server backups on S3/SFTP/FTP/SMB are found again because their list is in the restored database.
6. **Remote nodes** keep running and reconnect by themselves. Check **Admin, Nodes**.
7. **Make a new panel backup** on the new machine once everything is back (the schedule continues by itself).

## Restore options

`get.sh --restore` and `deploy/install.sh --restore` pass everything on to `deploy/panel-restore.sh`, which you can also run from a
checkout:

```bash
sudo deploy/panel-restore.sh --from <location> [--key-file key.txt] [--sha256 <hex>] [--md5 <hex>] [--verify-only] [--force [--yes]] [--no-install]
```

| `--from` | Credentials (environment, never in the URL) |
|---|---|
| `/path/to/panel-backup-….tar.zst.age` | the `.sha256` and `.md5` next to it are checked when present |
| `https://…` | e.g. the *Download* link of an S3 backup (a presigned URL, valid 10 minutes) |
| `s3://<bucket>/<key>` | `DR_S3_ENDPOINT` (required), `DR_S3_REGION`, `DR_S3_ACCESS_KEY`, `DR_S3_SECRET_KEY`, `DR_S3_PATH_STYLE=0` for virtual-host style |
| `sftp://<user>@<host>[:port]/<path>` | `DR_PASSWORD`, and `DR_SFTP_HOST_KEY` (an `authorized_keys` line, e.g. from `ssh-keyscan`) or `DR_SFTP_INSECURE=1`. An absolute path starts with `//` |
| `ftp://…`, `ftps://…` (explicit TLS) | `DR_PASSWORD` |
| `smb://[<domain>;]<user>@<host>[:port]/<share>/<path>` | `DR_PASSWORD` |

- Checksums: `--sha256` (otherwise the `.sha256` next to the backup) and `--md5` (otherwise the `.md5` next to it). Both are checked
  before anything is decrypted; a mismatch stops with `checksum mismatch: the archive has MD5 …, expected …`. Older panel backups have
  no `.md5`: then only the SHA-256 is checked. A presigned `https://` link has no files next to it: pass both from the panel.
- The recovery key: `--key-file FILE`, or `PANEL_RECOVERY_KEY` in the environment, otherwise it is asked for. `--key KEY` works but
  ends up in the shell history.
- `--verify-only`: download, decrypt and check, change nothing.
- **Safety**: on a machine where a panel with data already runs (users or servers in the database, a database volume, or server specs
  in the state) the restore refuses. `--force` restores anyway and **replaces** the database, `panel.env`, daemon state, certificates and
  mail (it asks you to type the panel domain; `--yes` skips that). The previous `panel.env` and state are kept next to them as
  `*.before-restore-<time>`. Server files and server containers on that machine are not touched. Running a restore again on the same
  machine is safe this way: it restores everything again from the same archive.
- A backup from a newer panel version than the checkout is refused (the database would have newer migrations); use `PANEL_REF=main`
  with `get.sh`, or `--force`.
- `--no-install`: restore the data but do not run `deploy/install.sh` (do that yourself afterwards).
- The working directory (`/var/tmp/panel-restore-<time>`, mode 700, `--work`) holds the decrypted data and is removed at the end.

## Testing your backups

A backup you never restored is a hope, not a backup. At least now and then:

```bash
sudo deploy/panel-restore.sh --from <location> --key-file key.txt --verify-only
```

This proves that the file is complete (SHA-256 and MD5), that your key opens it, and that every part matches its checksum, without
touching anything.
For a full test, restore on a spare machine or VM (with other DNS, or none).

## How it works

- **Format**: `age( zstd( tar ) )`. The tar holds `manifest.json` (first; versions, domains, databases, volumes, and the size and SHA-256
  of every file), `panel.env`, `postgres.sql`, `mariadb.sql`, `mariadb-users.sql`, `state.tar`, `volumes/<name>.tar`,
  `server-backups.json` and `dns.json`. The SHA-256 and MD5 of the encrypted file are stored in the panel and in `<file>.sha256` and
  `<file>.md5`.
- **Encryption**: age with an X25519 recipient: per backup a random file key, ChaCha20-Poly1305 per 64 KiB block (STREAM), so damage or a
  truncated file is detected while reading. age does not prove *who* made a file (anyone with the public key can encrypt), so compare the
  SHA-256 with the one the panel showed (`--sha256`) when you download from a location you do not fully trust.
- **From the panel**: the daemon on the panel machine runs `deploy/panel-backup.sh --stream` and streams the tar through zstd and age
  straight to the backup location (S3 multipart, SFTP/FTP/SMB via `.part` and rename), with SHA-256 and MD5 computed while streaming; a failed
  or cancelled backup leaves no object behind. Daemon API: `PUT/GET/DELETE /api/panel-backups/{id}` (`packages/api/openapi.yaml`).
- **Panel**: table `panel_backups`, settings `panel_dr_key` (public key and fingerprint only) and `panel_dr_settings` (schedule,
  location, retention); procedures `admin.panelBackups.*`.
- **Test**: `deploy/test-panel-dr.sh` (part of `make check`) makes a panel backup of a test stack (PostgreSQL with all migrations,
  MariaDB, certificate and mail volumes), throws that "machine" away, restores it on a second one and checks every part, including
  wrong keys, damaged files and the refusal without `--force`.
