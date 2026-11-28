package mail

import (
	"context"
	"io"
)

// Deze functies zijn voor internal/webmail: dezelfde labelcontrole en argv-exec als de rest van de mailmodule.

// Rspamc draait `rspamc <args...>` in panel-rspamd met stdin (bv. een ruw bericht voor learn_spam/learn_ham).
func (s *Service) Rspamc(ctx context.Context, stdin io.Reader, args ...string) (string, error) {
	return s.exec(ctx, s.cfg.Rspamd, stdin, append([]string{"rspamc"}, args...)...)
}

// Doveadm draait `doveadm <args...>` in panel-dovecot met stdin (bv. een Sieve-script voor `sieve put`).
func (s *Service) Doveadm(ctx context.Context, stdin io.Reader, args ...string) (string, error) {
	return s.exec(ctx, s.cfg.Dovecot, stdin, append([]string{"doveadm"}, args...)...)
}

// EnvValue geeft KEY uit het env-bestand (PANEL_ENV_FILE) als het daar staat, anders def. Zo werkt een
// waarde die mail.sh/install.sh later in panel.env zette zonder herstart van de daemon.
func (s *Service) EnvValue(key, def string) string { return s.envOr(key, def) }
