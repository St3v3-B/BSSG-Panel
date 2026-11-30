# GitHub "About" settings (for the repository owner)

Proposal for the repository's About box, topics and social preview. Everything except the social preview can be set with `gh`.

## Description (max 350 characters)

```
Self-hosted control panel for Minecraft and Steam game servers, websites and mail on your own hardware. Docker isolation, automatic HTTPS, encrypted and restore-tested backups to S3/SFTP/SMB, one-command disaster recovery, multi-node, live updates, PWA and a REST API. Next.js + Go + Caddy.
```

## Website

```
https://github.com/harbor-panel/Harbor-Panel/releases/latest
```

(Replace with a docs or demo site once there is one.)

## Topics (20, the GitHub maximum)

```
minecraft minecraft-server game-server-panel game-server-hosting hosting-panel control-panel self-hosted pterodactyl-alternative web-hosting mailserver docker caddy nextjs golang typescript trpc velocity papermc disaster-recovery multi-node
```

## Commands

```bash
gh repo edit harbor-panel/Harbor-Panel \
  --description "Self-hosted control panel for Minecraft and Steam game servers, websites and mail on your own hardware. Docker isolation, automatic HTTPS, encrypted and restore-tested backups to S3/SFTP/SMB, one-command disaster recovery, multi-node, live updates, PWA and a REST API. Next.js + Go + Caddy." \
  --homepage "https://github.com/harbor-panel/Harbor-Panel/releases/latest"

# replace the topics (none are set yet)
gh repo edit harbor-panel/Harbor-Panel \
  --add-topic minecraft,minecraft-server,game-server-panel,game-server-hosting,hosting-panel,control-panel,self-hosted \
  --add-topic pterodactyl-alternative,web-hosting,mailserver,docker,caddy,nextjs,golang,typescript,trpc \
  --add-topic velocity,papermc,disaster-recovery,multi-node
```

## By hand in the web interface

- **Social preview**: Settings, General, Social preview, *Edit*, upload [`social-preview.png`](social-preview.png) (1280×640).
  This cannot be set through the API.
- **Discussions** (optional): Settings, General, Features, Discussions. Then re-enable the commented "Questions and ideas" link in
  [`.github/ISSUE_TEMPLATE/config.yml`](../../.github/ISSUE_TEMPLATE/config.yml).
- **Private vulnerability reporting**: Settings, Code security, *Private vulnerability reporting*, Enable (SECURITY.md and the issue
  chooser link to it).
- **GHCR packages public**: Packages, each `harbor-panel-*` and `harbor-php`, Package settings, Change visibility, Public (so the README
  badge and installs without a login work). Optionally *Connect repository* so they show on the repository page.
- Optionally pin the repository on your profile.

## Assets

| File | Use |
|---|---|
| [`banner.svg`](banner.svg) | Top of the README (1280×320, works in dark and light themes) |
| [`social-preview.png`](social-preview.png) | Link previews (1280×640) |
| [`../screenshots/`](../screenshots/) | README screenshots and the hero animation; regenerate with [`capture.mjs`](../screenshots/capture.mjs) against the mock |
