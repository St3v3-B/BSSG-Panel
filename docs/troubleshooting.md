# Troubleshooting

## Logs

```bash
journalctl -u panel-daemon -f                 # daemon
docker logs -f panel-web                      # panel
docker logs -f panel-caddy                    # Caddy and certificates
docker compose --env-file /etc/panel/panel.env -f deploy/docker-compose.yml ps
```

## Common problems

| Symptom | Likely cause and fix |
|---|---|
| Certificate stays `issuing` or shows `dns_wrong` | The A record does not point at the node, or the Cloudflare proxy (orange cloud) is on. Set it to DNS only. |
| Every page goes to `/setup` | The installation wizard is not finished. Enter the setup code from the installer output or `docker logs panel-web 2>&1 \| grep 'Setup code'`; a new code: `sudo deploy/install.sh --reset-setup-code`. |
| Discord says "invalid redirect" | The redirect URI in the Discord portal must be exactly `https://<PANEL_DOMAIN>/api/auth/discord/callback`. |
| `/admin` redirects to Account | Admins must enable 2FA and verify it in the current session. |
| Login says you are blocked or pending | An admin has to approve or unblock your account. |
| Website shows "this website is being set up" | The install is still running. PHP templates compile extensions on first install (one to two minutes). |
| Upload refused, disk full | The server hit its disk limit. Delete files or ask an admin to raise it. The warning appears at 90%. |
| Console does not connect | Check that `NODE_DOMAIN` resolves to the node and that `systemctl status panel-daemon` is running. |
| Minecraft server killed right after start | Memory limit too low for the heap. Give it more RAM. |
| Server status `unknown` | The panel cannot reach the node. Check the daemon, Caddy and the node's token. |
| Port 80, 443 or 2022 already in use | Stop the other service. The installer needs them. |
| Bedrock players cannot join | Open the UDP port in your firewall and check the Bedrock tab. |
| "Too many attempts" / HTTP 429 | A rate limit (see [Rate limits](admin-guide.md#rate-limits)). Wait for the time in `Retry-After`; scripts with an API key should stay under 120 requests per minute. |
| Signed out after entering 2FA codes | After 5 wrong codes the not yet verified session ends. Sign in with Discord again and wait 10 minutes before the next code; check the clock of the phone. |
| Discord is down and nobody can log in | Use the emergency login link on the login page. Not set up yet: `sudo deploy/install.sh --set-emergency-password` on the panel host. |
| Emergency login says "too many attempts" | 5 failures from your IP or 20 in total within 15 minutes. Wait, or run `--set-emergency-password` again on the host (that lifts the global lockout and gives a new QR code). |
| Sleeping server does not wake up | It was stopped by hand (that means off), or the template does not support sleep mode. Only a real login wakes it, not a server-list ping. |
| A site or game server cannot reach a machine on your LAN | The egress filter blocks traffic from server containers to the host and private ranges (see [Network isolation](admin-guide.md#network-isolation)). Add the address to `DOCKER_EGRESS_ALLOW` in `panel.env` and restart the daemon, or use a public address. |
| SFTP says "access denied" with the right password | The SFTP password is set per server (Settings tab). After 10 failures for the same username from your IP, or 30 from your IP in total, logins are refused for 10 minutes. |

## Things worth knowing

- There is no IPv6. Remove AAAA records for your domains.
- Restarting `panel-daemon` does not stop game servers. Containers belong to Docker.
- The panel only touches Docker objects with its own labels, so other containers on the machine stay untouched.

## Still stuck?

Open an issue with the output of `docker compose ... ps`, the relevant log lines and the panel version (git commit). Remove domains, tokens and secrets first.
Security problems go through [SECURITY.md](../SECURITY.md).
