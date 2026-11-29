package mail

import (
	"context"
	"strings"
	"time"
)

// DAVProfile is het compose-profiel van de DAV-dienst (Radicale, agenda en contacten).
const DAVProfile = "mail-dav"

// DAVContainer is de containernaam van Radicale (labels als de mailcontainers).
const DAVContainer = "panel-radicale"

// DAVStatus is het MailDavStatus-schema.
type DAVStatus struct {
	Enabled bool `json:"enabled"`
	Running bool `json:"running"`
}

// DAV geeft of het profiel mail-dav in COMPOSE_PROFILES staat en of panel-radicale draait.
func (s *Service) DAV(ctx context.Context) (DAVStatus, error) {
	st := DAVStatus{}
	for _, p := range strings.Split(s.envOr("COMPOSE_PROFILES", ""), ",") {
		if strings.TrimSpace(p) == DAVProfile {
			st.Enabled = true
		}
	}
	st.Running = s.running(ctx, DAVContainer)
	return st, nil
}

// SetDAV zet de DAV-dienst aan of uit (`deploy/mail.sh dav-enable|dav-disable`).
func (s *Service) SetDAV(ctx context.Context, on bool) (DAVStatus, error) {
	if on && s.Hostname() == "" {
		return DAVStatus{}, ErrNotConfigured
	}
	action := "dav-disable"
	if on {
		action = "dav-enable"
	}
	if err := s.runMailScript(ctx, action, 10*time.Minute); err != nil {
		return DAVStatus{}, err
	}
	return s.DAV(ctx)
}
