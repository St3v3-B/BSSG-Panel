# Backups and schedules

This page is about **server backups** (the files of game servers and websites). Backing up and restoring the panel itself
(database, `panel.env`, certificates, mail) is [disaster recovery](disaster-recovery.md).

## Backup locations

An admin adds locations under **Admin, Backups, Storage locations** and can run a connection test on each (a small file is written, read
back and deleted). A default location can be chosen per node. Passwords and keys are stored encrypted and never shown again.

| Type | Fields | Notes |
|---|---|---|
| **S3** (AWS S3, MinIO, Backblaze B2, Cloudflare R2, `rclone serve s3`) | Endpoint URL, bucket, region, path-style, access key, secret key | Full and incremental backups; downloads through a presigned link |
| **SFTP** | Server, port (22), user, password, folder | The first successful test records the server's host key (shown as `SHA256:…`); backups are refused until then, and when the key changes. Changing the server or port clears the recorded key |
| **FTP / FTPS** | Server, port (21), user, password, folder, TLS | Use TLS (explicit FTPS) where the server supports it; plain FTP sends the password unencrypted. Passive mode |
| **SMB** (Windows share, Synology/QNAP/Unraid NAS) | Server, port (445), share, user, password, optional domain, folder | SMB 2/3 |

For SFTP, FTP and SMB the node daemon writes each full backup as `<folder>/servers/<uuid>/<id>.tar.zst`, first under a `.part` name that is
renamed when the upload is complete, so an interrupted backup never looks like a finished one. Incremental backups (restic) work on all four
types; on SFTP, FTP and SMB the repository is `<folder>/restic/<uuid>` (SMB: inside the share). Downloads of full backups stream through the
panel, deletions and tests go through the daemon on the panel machine, so that machine must be able to reach the location too.

How restic reaches the location:

- **SFTP**: restic's own sftp backend. ssh gets a generated config with the recorded host key only (`StrictHostKeyChecking yes`, only that key
  type), password authentication through an askpass script that reads the password from the container environment (never from a file or an
  argument), and no agent, key or forwarding. Without a recorded host key, or when the key changed, the backup is refused.
- **FTP and SMB**: restic has no backend for them, so the node starts a second short-lived container next to restic, the official rclone image
  (pinned by version and digest), running `rclone serve restic` on `127.0.0.1`. The restic container shares only that container's network
  namespace, so nothing else (also not the server itself) can reach that REST server. The rclone configuration exists only in the environment of
  that container (`RCLONE_CONFIG_PANEL_*`; the password is obscured inside the container) and nowhere on disk. Both containers are removed after
  each command. FTP uses passive mode; with the egress filter on and the FTP server on the LAN, all ports of that host are allowed for the
  duration of the command. rclone's FTP and SMB backends are mature (rclone 1.76), but they are slower than S3 for many small files: restic's
  packs keep the number of files low (about one per 16 MiB).

## Two kinds of backup

| | Full | Incremental |
|---|---|---|
| Format | One object per backup: `servers/<uuid>/<id>.tar.zst.age` (encrypted), older ones `servers/<uuid>/<id>.tar.zst` | A [restic](https://restic.net) snapshot in one repository per server (`s3:<endpoint>/<bucket>/restic/<uuid>`, or `<folder>/restic/<uuid>` on SFTP, FTP and SMB) |
| Speed and size | Reads and uploads everything every time | Only changed data is uploaded (deduplicated, compressed) |
| Checksum | SHA-256 and MD5 of the object as stored (encrypted bytes), checked on restore, download and restore test; see [Checksums](#checksums) | restic checks every blob it reads |
| Encryption | age (panel key + recovery key), on by default; see [Encryption](#encryption) | restic's own (one password per server) |
| Download | Yes, through a one-time link (decrypted by the panel) | No |
| Restore | Whole server | Whole server, or selected files and folders |
| Cleanup | Maximum number of backups per server (oldest goes first) | Retention policy per server (see below) |

Full is the default and works exactly as before. Incremental is meant for large worlds that should be backed up often (for example every
hour). Both kinds can go to the same location and can be mixed on one server.

The kind is chosen per backup (the **Type** field on the Backups tab), per schedule (the backup type of a `backup` schedule) or as the
server default under **Backup settings** (used when nothing else is chosen).

## Creating and restoring

On the **Backups** tab of a server:

- **Create** a backup, optionally including the server's databases (they are dumped with `mariadb-dump`; in an incremental snapshot they
  are stored under `/_databases/<name>.sql`).
- Every backup shows its kind, size and status; a full backup also its SHA-256 and MD5 checksums (each with a copy button), an incremental
  one its snapshot id and how much new data it added to the repository. A failed backup shows its reason and triggers a notification.
- **Restore** needs the `backup.restore` permission. A full restore stops the server, unpacks into a temporary folder, swaps the data and then
  restores the databases. If anything fails before the swap, the current files stay untouched; if a database fails, the old files come back.
- **Browse files** (incremental only): open folders of a snapshot, tick files and folders and restore them either to their **original
  location** (overwrites those paths, other files stay) or into a new folder **`/restore-<date>/`** in the server root. The server keeps
  running. Paths always stay inside the server's files, also through symlinks. When the server is over its disk limit, this is refused.
- **Download** a full backup through a one-time link. An encrypted backup is streamed through the panel and decrypted on the
  way (by the node daemon on the panel machine, which gets the key for that request only), so you get a normal `tar.zst`.
  Admins can also download the encrypted object as stored (`.tar.zst.age`; for S3 a presigned link).
- You can delete backups by hand; for an incremental backup this removes the snapshot (`restic forget`); the data is freed at the next prune.

## Incremental backups in detail

- **Repository and password.** Every server gets its own restic repository with its own random password. The panel stores the password
  encrypted (`server_backup_settings.restic_password_enc`) and sends it to the node with each operation; it never appears in logs or error
  messages. The location is fixed at the first incremental backup, so the snapshots stay reachable when the node's default target changes.
  Moving a server to another node (transfer) does not involve backups; the repository is keyed by the server uuid and keeps working on the
  new node.
- **How restic runs.** The node daemon runs the official restic image (pinned by version and digest) as a short-lived container:
  uid 1000, no capabilities, read-only root filesystem, the server's files mounted read-only, on the server's own network
  (`panel-site-<uuid>`) for access to the location (for FTP and SMB: in the network namespace of the rclone container, see above). It carries the labels of a temporary container (`panel.role=install`) and is named
  `panel-<uuid>-restic-<hex>`. A restic cache per server is kept in `$DATA_DIR/cache/restic/<uuid>`.
- **Retention.** After each incremental backup the node runs `restic forget` with the server's policy: keep the last *N* snapshots, one per
  day for *D* days and one per week for *W* weeks (defaults 10 / 7 / 4; at least one must be above zero). Snapshots that are forgotten
  disappear from the list. `restic prune`, which actually frees space, runs with it at most once a day.
- **One operation at a time.** A node runs one backup or restore per server at a time (full and incremental together). A stale lock (for
  example from an interrupted container) is removed automatically when the repository turns out to be locked.
- **Progress** is shown live, like for full backups (`backup_progress`), and can be cancelled while uploading or downloading.
- The plan limit "maximum backups" counts full backups only; incremental snapshots are bounded by the retention policy.

## Schedules

The **Schedules** tab runs tasks on a cron expression (five fields, timezone `Europe/Amsterdam`).

| Action | What it does |
|---|---|
| `restart` | Restart the server |
| `command` | Send a console command (game servers) |
| `backup` | Create a backup: full, incremental or the server default |
| `exec` | Run a shell command in a website container; the last 4 KiB of output is kept |

You can run any schedule immediately with **Run now**.

## Checksums

Every full backup, every mailbox in a mail backup and every panel backup gets two checksums, computed while streaming in the same
pass and over exactly the same bytes: the object as it is stored on the location (for an encrypted backup the encrypted bytes).

- **SHA-256 is the primary integrity check.** It is what the panel relies on.
- **MD5 is an extra check** for compatibility with tools and storage that know MD5: `md5sum`, the ETag of S3 for single-part uploads,
  NAS software and backup tools that compare MD5s. A collision-resistant check is still SHA-256.
- Both are stored with the backup (`backups.md5`, `mail.backup_items.md5`, `panel_backups.md5`), reported by the node (`md5` next to
  `sha256` in `POST /api/remote/backups/{id}` and in the mail backup job) and shown with the backup, each with a copy button.
- **On S3** the MD5 is also stored as user metadata `x-amz-meta-md5`. A streamed upload is multipart (its ETag is not an MD5), and
  the MD5 is only known at the end, so after the upload the node copies the object onto itself on the server side with that metadata
  (no download; above 5 GiB as a multipart copy) and, in a versioned bucket, removes the version without metadata. On AWS the ETag
  of that copy is then the MD5 as well. **Not on a locked bucket (object lock):** the first version is locked and a copy would take
  the space twice; there the per-part `Content-MD5` that object lock requires is sent as before, and the MD5 is in the panel only.
  SFTP, FTP and SMB have no metadata; panel backups get a `.md5` file next to the archive (format of `md5sum`).
- **Restore, download and restore test check both.** A restore downloads, checks length, SHA-256 and MD5 and only then swaps the data;
  a mismatch fails with `checksum mismatch: … (MD5 is …, expected …)` and changes nothing. A download through the panel (SFTP, FTP, SMB,
  and every decrypted download) is checked by the node while streaming: when something does not match, the connection is aborted before
  the last byte, so the file never arrives as complete. A presigned S3 link is served by S3 itself; compare the checksums shown in the
  panel (`sha256sum`, `md5sum`).
- **Old backups without an MD5 keep working**: only the SHA-256 is checked. Incremental (restic) backups have no object checksum; restic
  verifies every blob it reads.

## Encryption

New full backups and mail backups are encrypted while they are uploaded (the default; an admin can turn it off). Nothing is
buffered in memory or written to disk first: the node streams `tar → zstd → age → upload` and computes the SHA-256 and MD5 over the
encrypted bytes, so the checksums still describe exactly the object on the location.

**Format.** The [age](https://age-encryption.org/v1) file format (version 1) with X25519 recipients, via `filippo.io/age`.
Chosen over a home-made construction because it is a small, reviewed, documented format with an existing command-line tool:
backups stay readable without this panel. The header wraps a random file key for each recipient (HKDF + ChaCha20-Poly1305,
with an HMAC over the header); the payload is STREAM: ChaCha20-Poly1305 in 64 KiB chunks, the nonce is a chunk counter plus a
last-chunk flag, so changed, reordered, removed or truncated chunks are detected. A restore checks the SHA-256 **and** the
authentication of every chunk; nothing is swapped into place before both succeeded.

**Recognising the format.** Encrypted objects start with `age-encryption.org/v1` and are named `….tar.zst.age`; the panel
records `encryption = 'age'` per backup. Old backups (plain `tar.zst`) restore as before. When the panel knows a backup is
encrypted, an object without the age header is refused (it may have been replaced).

**Keys.**

- **Panel key**: an X25519 key pair generated by the panel at the first backup, kept in a key ring (`backup_keys`). The
  private keys are stored encrypted with `PANEL_ENCRYPTION_KEY`. A node gets only the public keys for a backup, and the
  private key of *that* backup only for the duration of a restore, a decrypted download or a restore test, exactly like
  the location credentials; it never appears in logs, error messages or on disk.
- **Key rotation**: **Admin, Backups, Encryption and keys, Rotate panel key** makes a new key pair the active key. New backups
  use it; every backup remembers the key it was encrypted for (`encryption_key_id` on `backups` and
  `mail.backup_items`), so older backups keep restoring, downloading and testing with their own key, which stays in the
  ring with its creation and replacement date. An old key can be removed only when it is not the active key and no stored
  backup (server or mail, in any state) still needs it; the database enforces the same with a foreign key. Backups from
  before the key ring belong to the first key (migration 0053 moves the old `settings.backup_key` into the ring).
  Rotating the panel key does not touch the recovery key.
- **Recovery key**: under **Admin, Backups, Encryption and keys** an admin creates a second key pair. Its private key is shown
  **once** (copy it or download the key file) and the panel keeps only the public half. Every backup encrypted after that is
  also encrypted for the recovery key, so it can be opened without the panel and without `PANEL_ENCRYPTION_KEY`. Store it
  offline (password manager, printed in a safe). Replacing it affects new backups only; older backups need the old recovery
  key (or the panel key).
- Losing both the panel database (or `PANEL_ENCRYPTION_KEY`) and the recovery key means the encrypted backups are lost.

### Decrypting by hand

With the recovery key file (`# …` lines are comments, then `AGE-SECRET-KEY-1…`):

```sh
# with the age tool (https://github.com/FiloSottile/age, also in most distributions)
age -d -i recovery-key.txt 1234.tar.zst.age | zstd -d | tar -x -C restore/

# or with the node daemon binary, no extra tools
panel-daemon backup-tool decrypt -i recovery-key.txt -o 1234.tar.zst 1234.tar.zst.age
zstd -d < 1234.tar.zst | tar -x -C restore/
```

The archive holds the server files and, with databases, `_databases/<name>.sql` (load with `mariadb <name> < <name>.sql`).
Mail backups are one object per mailbox (`mail/<domain>/<run>/<address>.tar.zst.age`) with the contents of the Maildir.
`panel-daemon backup-tool keygen` prints a new key pair in the same format (like `age-keygen`).

## Locked buckets (object lock)

An S3 location can use **S3 Object Lock** (WORM): set the mode (governance or compliance) and the retention in days on the
location. The bucket must have been created with object lock enabled (that cannot be added later); **Test** checks it and
fails with `OBJECT_LOCK_NOT_ENABLED` otherwise.

- Every full backup and mail backup is uploaded with `x-amz-object-lock-mode` and `retain-until-date` = start + retention
  (multipart with Content-MD5 per part, which object lock requires; no `x-amz-meta-md5`, see [Checksums](#checksums)). The panel stores that date (`locked_until`) and shows
  **Locked until …** with the backup.
- **Deleting** a locked backup is refused (`BACKUP_LOCKED`) and the backup stays listed. **Cleanup** (maximum number of
  backups, mail retention) skips locked backups and logs that once (`server.backup.prune_locked`); the next cleanup after the
  date removes them. Removing deletes every version of the object (in a versioned bucket a plain delete would only add a
  delete marker and free nothing); if S3 still refuses, that is reported, never ignored.
- Governance retention can be lifted by an account with `s3:BypassGovernanceRetention`; compliance retention by nobody, not
  even the root account, until it expires. Choose compliance only when that is what you want.
- Incremental (restic) backups cannot use a locked location: restic deletes lock and index files and prune could not free
  anything there.

## Automatic restore tests

A backup is only useful if it can be restored. The panel tests that regularly:

- **When**: per location every *N* days (location setting, or the global setting under **Admin, Backups, Restore tests**;
  default 7 days, 0 = off). **Test a backup now** starts one immediately.
- **What**: a random backup out of the ten most recent completed full backups on that location. The node of its server:
  1. downloads the object to a temporary folder and checks length, SHA-256 and MD5 (only SHA-256 for old backups without MD5);
  2. starts a throwaway container (`panel-<uuid>-verify-<hex>`, temporary-container labels, **no network**, read-only root
     filesystem, uid 1000, no capabilities, 1 GiB memory) with the object mounted read-only. In it the daemon binary itself
     (also mounted read-only) decrypts the object (the key only in that container's environment), unpacks it **completely**
     into a temporary folder with the same safe extraction as a restore, checks that every database dump is complete (it
     must end with `-- Dump completed`) and, if enabled (default), loads the dumps into a temporary MariaDB inside the same
     container (socket only, no network);
  3. reports the result and removes the container and all temporary files.
- The server itself is not touched and keeps running; a backup or restore of the server is not blocked. One restore test runs
  per node at a time.
- **Result**: with the backup (**Last tested …**, passed or failed with the reason, number of files and unpacked size,
  loaded databases) and in the admin overview of recent tests. A failed test sends the notification **Backup restore test
  failed** (to the same recipients as a failed backup) and updates open backup pages live.
- **Incremental part per test**: the admin setting *Incremental backups: data read per test* (default 5 %).

### Mail backups

With the same settings (interval per location or global, *Test a mail backup now*) the panel tests mail backups too:

1. per location a random run out of the ten most recent completed (or partial) mail backups, and from it a random mailbox;
2. the node on the panel machine downloads that object to a temporary folder and checks length, SHA-256 and MD5;
3. a throwaway container (`panel-mail-verify-<item>-<hex>`, labels of a mail import container so a restarted daemon removes leftovers,
   **no network**, read-only root filesystem, user nobody, no capabilities, 512 MiB) gets the object read-only; the daemon binary in it
   (`backup-tool verify-maildir`) decrypts it (the key only in that container's environment), unpacks it **completely** with the same
   safe extraction as a restore and checks that it is a valid **Maildir**: a `Maildir` folder with `cur` and `new`, the same in every
   subfolder (`Maildir/.<folder>`), and every message a regular, non-empty file that starts with a header line (or with the magic of a
   compressed message). An empty archive (a mailbox that never received mail) is valid;
4. the result (folders, messages, checked MD5) is shown with that mailbox in the mail backup and in the admin overview; a failure sends
   **Backup restore test failed** to the admins. The mailbox itself and Dovecot are not touched.

### Incremental backups (restic)

Per repository (every server with incremental backups; the interval of its location or the global one) the node runs, in the normal
restic container of that server (same network, cache and, for SFTP, FTP and SMB, the same sftp/rclone route as a backup):

1. `restic check --read-data-subset=<n>%`: the structure of the repository plus *n* % of the data packs is read and checked against
   their hashes (0 % = structure only). Over time, with a random subset every time, all data gets read;
2. a **sample restore**: a random regular file of at most 1 MiB from the latest snapshot is restored with `restic restore --include` to
   a temporary folder and its size compared (restic checks the hash of every blob it restores). The folder is removed afterwards; the
   server's files are not touched.

The result is stored with that snapshot (*Last tested …*, how much data was read, the sample file) and in the admin overview; a failure
sends the notification. One repository test per node at a time. The test holds the server's slot so stale-lock removal stays safe, but
it **gives way**: a backup, restore or forget of that server that starts meanwhile cancels it (the panel tries again later), so a
scheduled backup is never refused because of a test. *Test an incremental backup now* starts one immediately.
