# Caddy met de DNS-modules voor wildcard-certificaten via de DNS-challenge: Cloudflare en PowerDNS (de eigen DNS-server
# van het panel; Caddy praat daarbij met de beperkte ACME-DNS-API van het panel, zie docs/dns.md).
# Versies gepind; bij een update beide CADDY_VERSION-regels en de module samen verhogen.
ARG CADDY_VERSION=2.11.9

FROM caddy:${CADDY_VERSION}-builder AS builder
ARG CADDY_VERSION
# Security updates for transitive Go modules pending the next upstream Caddy release.
RUN xcaddy build v${CADDY_VERSION} \
    --with github.com/caddy-dns/cloudflare@v0.2.4 \
    --with github.com/caddy-dns/powerdns@v1.0.2 \
    --replace golang.org/x/net=golang.org/x/net@v0.62.0 \
    --replace go.opentelemetry.io/otel/sdk=go.opentelemetry.io/otel/sdk@v1.47.0 \
    --replace go.opentelemetry.io/otel/sdk/log=go.opentelemetry.io/otel/sdk/log@v1.47.0 \
    --replace go.opentelemetry.io/otel/trace=go.opentelemetry.io/otel/trace@v1.47.0

FROM caddy:${CADDY_VERSION}
RUN apk upgrade --no-cache
COPY --from=builder /usr/bin/caddy /usr/bin/caddy

# Een autosave van vóór `persist_config off` (Caddyfile) kan nog DNS-API-tokens bevatten: weghalen bij elke start.
# Caddy leest hem niet (geen --resume); de basisconfig komt altijd uit de Caddyfile, de dynamische routes van de daemon.
CMD ["/bin/sh", "-c", "rm -f \"${XDG_CONFIG_HOME:-/config}/caddy/autosave.json\" && exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile"]
