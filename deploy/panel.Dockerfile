# syntax=docker/dockerfile:1
# Panel-image: bouwt de monorepo en draait de Next.js-standalone-server als uid 1000.
# Build-context = root van de repo:  docker build -f deploy/panel.Dockerfile .
# (docker compose doet dat via deploy/docker-compose.yml.) Wat niet in de context hoort
# staat in deploy/panel.Dockerfile.dockerignore.

ARG NODE_IMAGE=node:22-bookworm-slim
ARG GO_IMAGE=golang:1.26-bookworm

# Daemon voor remote nodes (amd64 en arm64), uit dezelfde commit als het panel. Het panel serveert ze op
# /join/daemon/<arch> (met .sha256) voor `curl .../join | sudo bash` en voor "Update daemon".
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS daemon
ARG PANEL_COMMIT=dev
WORKDIR /src
COPY daemon/go.mod daemon/go.sum ./
RUN go mod download
COPY daemon/ ./
RUN set -e; mkdir -p /out; for arch in amd64 arm64; do \
      CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -ldflags "-s -w -X main.version=0.1.0-${PANEL_COMMIT}" -o /out/panel-daemon-linux-$arch ./cmd/panel-daemon; \
      (cd /out && sha256sum panel-daemon-linux-$arch | cut -d' ' -f1 > panel-daemon-linux-$arch.sha256); \
    done

# Bestanden die join.sh op een node zet (compose, Caddy-build, systemd-unit) + checksum. PANEL_RELEASE (alleen de
# release-workflow zet hem, op een release-commit) komt als release.env mee: join.sh haalt dan de kant-en-klare
# Caddy-image van die versie in plaats van hem op de node te bouwen.
FROM ${NODE_IMAGE} AS nodefiles
ARG PANEL_RELEASE=
WORKDIR /node
COPY deploy/docker-compose.node.yml ./
COPY deploy/caddy ./caddy
COPY deploy/systemd ./systemd
COPY deploy/dns.sh deploy/node-update.sh deploy/rebrand-migrate.sh ./
COPY deploy/lib/release-verify.sh ./lib/
RUN set -e; mkdir -p /out; chmod 755 dns.sh node-update.sh; files="docker-compose.node.yml dns.sh node-update.sh rebrand-migrate.sh lib caddy systemd"; \
    if [ -n "$PANEL_RELEASE" ]; then printf 'PANEL_RELEASE=%s\n' "$PANEL_RELEASE" > release.env; files="$files release.env"; fi; \
    tar -czf /out/node-files.tar.gz $files \
 && sha256sum /out/node-files.tar.gz | cut -d' ' -f1 > /out/node-files.tar.gz.sha256

FROM ${NODE_IMAGE} AS build
ENV NEXT_TELEMETRY_DISABLED=1 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
# pnpm-versie volgt "packageManager" in package.json.
COPY package.json /tmp/root-package.json
RUN PNPM_VERSION=$(node -p 'require("/tmp/root-package.json").packageManager.split("@")[1]') \
 && npm install -g --no-fund --no-audit "pnpm@${PNPM_VERSION}" \
 && pnpm --version
WORKDIR /repo
COPY . .
RUN --mount=type=cache,id=panel-pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter "@panel/web..."
RUN mkdir -p apps/web/public \
 && pnpm --filter @panel/web build \
 && pnpm --filter @panel/web build:cli

FROM ${NODE_IMAGE} AS runtime
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
 && rm -rf /var/lib/apt/lists/*
# Git-versie van de checkout (door install.sh meegegeven); getoond onder Admin > Settings > Updates.
ARG PANEL_COMMIT=unknown
ARG PANEL_COMMIT_DATE=
ARG PANEL_COMMIT_MESSAGE=
ARG PANEL_COMMIT_NUMBER=
# Versie uit VERSION.md (MAJOR.MINOR.PATCH).
ARG PANEL_VERSION=
# Label naast de versie uit STAGE (bv. beta); leeg = geen label.
ARG PANEL_STAGE=
ENV PANEL_VERSION=${PANEL_VERSION} \
    PANEL_STAGE=${PANEL_STAGE} \
    PANEL_COMMIT=${PANEL_COMMIT} \
    PANEL_COMMIT_DATE=${PANEL_COMMIT_DATE} \
    PANEL_COMMIT_MESSAGE=${PANEL_COMMIT_MESSAGE} \
    PANEL_COMMIT_NUMBER=${PANEL_COMMIT_NUMBER}
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    TEMPLATES_DIR=/app/templates
WORKDIR /app
# Code en templates zijn van root (alleen-lezen voor de app); alleen de Next-cache is schrijfbaar.
COPY --from=build /repo/apps/web/.next/standalone ./
COPY --from=build /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /repo/apps/web/public ./apps/web/public
# CLI voor het noodaccount: deploy/install.sh --set-emergency-password
COPY --from=build /repo/apps/web/emergency-cli.mjs ./apps/web/emergency-cli.mjs
# CLI voor de setup-code van de installatiewizard: deploy/install.sh (aan het eind) en --reset-setup-code
COPY --from=build /repo/apps/web/setup-cli.mjs ./apps/web/setup-cli.mjs
# argon2 staat in de standalone alleen in de pnpm-opslag; de CLI-bundel vindt hem via deze link.
RUN mkdir -p apps/web/node_modules && ln -s /app/node_modules/.pnpm/node_modules/@node-rs apps/web/node_modules/@node-rs
# npm, npx en corepack uit het Node-basisimage zijn in productie niet nodig (het panel draait met `node`), en hun eigen
# dependencies (bv. cross-spawn) gaven bevindingen in de Trivy-scan. Weg ermee: kleiner en minder aanvalsoppervlak.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
COPY --from=build /repo/packages/db/migrations ./packages/db/migrations
COPY --from=build /repo/templates ./templates
COPY --from=daemon /out/ /app/join/
COPY --from=nodefiles /out/node-files* /app/join/
COPY --from=build /repo/deploy/join/join.sh /app/join/join.sh
RUN mkdir -p apps/web/.next/cache && chown -R 1000:1000 apps/web/.next/cache
# De node-image heeft gebruiker "node" met uid/gid 1000.
USER 1000:1000
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
