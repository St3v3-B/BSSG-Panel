package server

import (
	"context"
	"fmt"
	"io"
	"net/netip"

	"panel/daemon/internal/engine"
	"panel/daemon/internal/spec"
)

// Hulpfuncties voor het backup-pakket: dat bouwt op de manager maar hoort niet in de
// levenscyclus-code.

// Engine geeft de Docker-laag.
func (m *Manager) Engine() engine.Engine { return m.eng }

// Volume is de datamap van een server.
func (m *Manager) Volume(uuid string) string { return m.volume(uuid) }

// DataDir is de basismap van de daemon ($DATA_DIR).
func (m *Manager) DataDir() string { return m.cfg.DataDir }

// Owner is de uid/gid waaronder servers draaien.
func (m *Manager) Owner() (int, int) { return m.cfg.UID, m.cfg.GID }

// EnsureServerNetwork maakt het eigen netwerk panel-site-<uuid> als het ontbreekt.
func (m *Manager) EnsureServerNetwork(ctx context.Context, uuid string) error {
	return m.ensureServerNetwork(ctx, uuid)
}

// EnsureImage haalt een image op als hij lokaal ontbreekt (met statusregels naar progress).
func (m *Manager) EnsureImage(ctx context.Context, image string, progress func(string)) error {
	return m.ensureImage(ctx, image, progress)
}

// ReadLines roept fn aan voor elke regel uit r (zoals de console: lange regels afgekapt).
func ReadLines(r io.Reader, fn func(string)) { readLines(r, fn) }

// Resources zet serverlimieten om naar cgroup-limieten (zoals voor de servercontainer).
func Resources(l spec.Limits) engine.Resources { return resources(l) }

// MariaDBName is de containernaam van de gedeelde MariaDB.
func (m *Manager) MariaDBName() string { return m.cfg.MariaDB }

// TempLabels geeft de labels voor een tijdelijke container van server uuid (role=install).
func (m *Manager) TempLabels(uuid string) map[string]string { return m.labels(uuid, RoleInstall) }

// DBNetwork geeft het netwerk waarop een tijdelijke container de databasehost host bereikt:
// altijd het eigen netwerk panel-site-<uuid> van de server (nooit de gedeelde standaardbridge).
// Voor de lokale MariaDB koppelt ensureSiteNetwork die eraan; een externe host bereikt de
// container via NAT (en, met het egress-filter aan, alleen als hij is toegestaan).
func (m *Manager) DBNetwork(ctx context.Context, s *Server, host string) (string, error) {
	ensure := m.ensureServerNetwork
	if host == m.cfg.MariaDB && s.IsWeb() {
		ensure = m.ensureSiteNetwork
	}
	if err := ensure(ctx, s.uuid); err != nil {
		return "", fmt.Errorf("server network: %w", err)
	}
	return SiteNetwork(s.uuid), nil
}

// Publish stuurt een bericht naar alle websockets van de server.
func (s *Server) Publish(v any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.publishLocked(v)
}

// HoldStopped stopt de server (als hij draait) en houdt hem uit tot release wordt
// aangeroepen: start- en stopacties wachten zolang. Na release start de server niet
// vanzelf; dat is aan de aanroeper.
func (s *Server) HoldStopped() (release func(), err error) {
	s.mu.Lock()
	installing := s.installing || s.state == StateInstalling
	deleted := s.deleted
	s.mu.Unlock()
	if deleted {
		return nil, ErrNotFound
	}
	if installing {
		return nil, &StateError{StateInstalling, "installation is running"}
	}
	s.opMu.Lock()
	if err := s.doStop(false); err != nil {
		s.opMu.Unlock()
		return nil, err
	}
	return s.opMu.Unlock, nil
}

// WasRunning meldt of de server draait of start (voor herstarten na een herstel).
func (s *Server) WasRunning() bool {
	st := s.State()
	return st == StateOnline || st == StateStarting
}

// StartAfter start de server op de achtergrond.
func (s *Server) StartAfter() { _ = s.Power("start") }

// CreatePoolNetwork maakt een bridge-netwerk met een /28 uit de netwerkpool (zoals panel-site-<uuid>) en geeft het
// subnet (nul als Docker koos: geen pool). Voor tijdelijke netwerken buiten servers om (mailimport).
func (m *Manager) CreatePoolNetwork(ctx context.Context, name string, labels map[string]string) (netip.Prefix, error) {
	if err := m.createNetwork(ctx, name, labels, serverSubnetBits); err != nil {
		return netip.Prefix{}, err
	}
	nets, err := m.eng.ListNetworks(ctx, labels)
	if err != nil {
		return netip.Prefix{}, err
	}
	for _, n := range nets {
		if n.Name == name {
			return n.Subnet, nil
		}
	}
	return netip.Prefix{}, nil
}
