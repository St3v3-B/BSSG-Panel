# Radicale (CalDAV/CardDAV) for the mail module: compose profile `mail-dav` (optional, see docs/mail.md, "Agenda en
# contacten"). Build context: deploy/mail. Alpine's Radicale package; configuration deploy/mail/radicale/config
# mounted read-only. Authentication is done by Caddy (forward_auth to the panel, mailbox address + password); Radicale
# only trusts X-Remote-User (auth type http_x_remote_user) and is only reachable on the internal network of Caddy and
# the panel (no published port).
FROM alpine:3.24
RUN set -eux; \
    apk upgrade --no-cache; \
    apk add --no-cache radicale py3-defusedxml ca-certificates tzdata; \
    addgroup -g 5232 radicale-panel; adduser -u 5232 -G radicale-panel -h /var/lib/radicale -s /sbin/nologin -H -D radicale-panel; \
    mkdir -p /var/lib/radicale/collections; chown -R 5232:5232 /var/lib/radicale; chmod 0750 /var/lib/radicale
USER 5232:5232
EXPOSE 5232
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD python3 -c "import socket; socket.create_connection(('127.0.0.1', 5232), 4)" || exit 1
ENTRYPOINT ["python3", "-m", "radicale", "--config", "/etc/radicale/config"]
