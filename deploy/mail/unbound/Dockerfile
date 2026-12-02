# Unbound: small recursive resolver for Rspamd (compose profile `mail`). Build context: deploy/mail.
# Alpine: no Python, SQLite or OpenSSL tools in the image. The paths in unbound.conf are the Debian ones, so an
# existing configuration keeps working.
FROM alpine:3.24
RUN set -eux; \
    apk upgrade --no-cache; \
    apk add --no-cache unbound dns-root-hints dnssec-root ca-certificates; \
    mkdir -p /usr/share/dns; \
    ln -s /usr/share/dns-root-hints/named.root /usr/share/dns/root.hints; \
    ln -s /usr/share/dnssec-root/trusted-key.key /usr/share/dns/root.key; \
    test -s /usr/share/dns/root.hints; test -s /usr/share/dns/root.key
EXPOSE 53/udp 53/tcp
CMD ["unbound", "-d", "-p", "-c", "/etc/unbound/unbound.conf"]
