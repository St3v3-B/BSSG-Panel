# Radicale (CalDAV/CardDAV) for the mail module: compose profile `mail-dav` (optional, see docs/mail.md, "Agenda en
# contacten"). Build context: deploy/mail. Debian's Radicale package; configuration deploy/mail/radicale/config
# mounted read-only. Authentication is done by Caddy (forward_auth to the panel, mailbox address + password); Radicale
# only trusts X-Remote-User (auth type http_x_remote_user) and is only reachable on the internal network of Caddy and
# the panel (no published port).
FROM debian:trixie-slim
RUN set -eux; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get upgrade -y; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends radicale python3-defusedxml ca-certificates; \
    rm -rf /var/lib/apt/lists/*; \
    groupadd -g 5232 radicale-panel; useradd -u 5232 -g 5232 -d /var/lib/radicale -s /usr/sbin/nologin -M radicale-panel; \
    mkdir -p /var/lib/radicale/collections; chown -R 5232:5232 /var/lib/radicale; chmod 0750 /var/lib/radicale
USER 5232:5232
EXPOSE 5232
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD python3 -c "import socket; socket.create_connection(('127.0.0.1', 5232), 4)" || exit 1
ENTRYPOINT ["python3", "-m", "radicale", "--config", "/etc/radicale/config"]
