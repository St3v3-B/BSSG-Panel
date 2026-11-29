# Backups and schedules

This page is about **server backups** (the files of game servers and websites). Backing up and restoring the panel itself
(database, `panel.env`, certificates, mail) is [disaster recovery](disaster-recovery.md).

## Backup locations

An admin adds locations under **Admin, Settings, Backup storage** and can run a connection test on each (a small file is written, read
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
| Format | One `tar.zst` object per backup (`servers/<uuid>/<id>.tar.zst`) | A [restic](https://restic.net) snapshot in one repository per server (`s3:<endpoint>/<bucket>/restic/<uuid>`, or `<folder>/restic/<uuid>` on SFTP, FTP and SMB) |
| Speed and size | Reads and uploads everything every time | Only changed data is uploaded (deduplicated, compressed) |
| Checksum | SHA-256 of the archive, checked on restore | restic checks every blob it reads |
| Download | Yes, through a one-time link | No |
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
- Every backup shows its kind, size and status; a full backup also its SHA-256 checksum, an incremental one its snapshot id and how much new
  data it added to the repository. A failed backup shows its reason and triggers a notification.
- **Restore** needs the `backup.restore` permission. A full restore stops the server, unpacks into a temporary folder, swaps the data and then
  restores the databases. If anything fails before the swap, the current files stay untouched; if a database fails, the old files come back.
- **Browse files** (incremental only): open folders of a snapshot, tick files and folders and restore them either to their **original
  location** (overwrites those paths, other files stay) or into a new folder **`/restore-<date>/`** in the server root. The server keeps
  running. Paths always stay inside the server's files, also through symlinks. When the server is over its disk limit, this is refused.
- **Download** a full backup through a one-time link.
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
