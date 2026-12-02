# Eén ingang voor alle checks. Zie CLAUDE.md.
SHELL := /bin/bash
.SHELLFLAGS := -euo pipefail -c
GO ?= go

.PHONY: check audit install openapi ts go db-migrate-test upgrade-test uninstall-test get-test prebuilt-test caddy-headers-test panel-dr-test node-update-test dev integration e2e fmt

check: install openapi ts go db-migrate-test upgrade-test uninstall-test get-test prebuilt-test caddy-headers-test panel-dr-test node-update-test
	@echo "make check: alles groen"

install:
	pnpm install --reporter=silent

openapi:
	pnpm --filter @panel/api run lint:openapi

ts:
	pnpm -r --if-present typecheck
	pnpm -r --if-present test

go:
	bash scripts/check-test-cleanup.sh
	bash scripts/cleanup-test-networks.sh
	cd daemon && bash ../scripts/gofmt-check.sh
	cd daemon && $(GO) vet ./...
	cd daemon && $(GO) build -o bin/panel-daemon ./cmd/panel-daemon
	cd daemon && $(GO) test -timeout 20m ./...

db-migrate-test:
	bash packages/db/scripts/test-migrate.sh

dev:
	pnpm --filter @panel/web dev

# Browser-e2e (Playwright) tegen echt panel + daemon.
e2e:
	bash tests/e2e/run.sh

# Bekende kwetsbaarheden (ook in CI, check.yml job audit). Niet in check: heeft de actuele databases van internet nodig.
GOVULNCHECK_VERSION ?= v1.9.0
audit:
	cd daemon && $(GO) run golang.org/x/vuln/cmd/govulncheck@$(GOVULNCHECK_VERSION) ./...
	pnpm audit --prod --audit-level high

# Alleen de orchestrator draait dit (zie CLAUDE.md).
integration:
	bash tests/integration/run.sh

fmt:
	cd daemon && gofmt -w .

upgrade-test:
	bash deploy/test-upgrade.sh

uninstall-test:
	bash deploy/test-uninstall.sh

# get.sh (installeren met één commando) in een kale Debian-container: nep-systemctl/docker, install.sh --dry-run.
get-test:
	bash deploy/test-get.sh

# install.sh op een release: kant-en-klare images en daemon, en de terugval op zelf bouwen (alleen --dry-run).
prebuilt-test:
	bash deploy/test-prebuilt.sh

# Security-headers van Caddy (security-review 7): echte caddy:2 op een vrije poort, eigen test-labels.
caddy-headers-test:
	bash deploy/caddy/test-headers.sh

# Disaster recovery: panelbackup maken -> machine weg -> terugzetten, tegen een eigen teststack (labels panel.test=true +
# eigen panel.instance, PANEL_ROOT in een tijdelijke map; geen systemctl, geen echte panel-*-containers). ~30 s.
panel-dr-test:
	bash deploy/test-panel-dr.sh

# Node bijwerken (deploy/node-update.sh): nep-release met testsleutel, nep-docker/systemctl, alles in een tijdelijke map.
node-update-test:
	bash deploy/test-node-update.sh
