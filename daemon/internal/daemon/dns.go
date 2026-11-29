package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"panel/daemon/internal/api"
	"panel/daemon/internal/dnsnode"
)

// dnsSvc koppelt de secundaire nameserver (internal/dnsnode) aan de API en het panel.
type dnsSvc struct{ s *dnsnode.Service }

func newDNSSvc(d *Daemon) *dnsSvc {
	c := d.cfg
	repoDeploy := ""
	if c.PanelRepoDir != "" {
		repoDeploy = filepath.Join(c.PanelRepoDir, "deploy")
	}
	script := d.deps.DNSScriptPath
	if script == "" {
		script = dnsnode.FindScript(c.DNS.ComposeDir, "/opt/panel-node", repoDeploy)
	}
	gid := 53
	if d.deps.DNSConfGID != nil {
		gid = *d.deps.DNSConfGID
	}
	return &dnsSvc{s: &dnsnode.Service{
		Opt: dnsnode.Options{
			ConfDir: filepath.Join(c.DataDir, "dns"), StateFile: filepath.Join(c.DataDir, "state", "dns.json"),
			Container: c.DNS.Container, Script: script, EnvFile: c.Mail.EnvFile,
			Enroll: c.DNS.Enroll, PublicIPv4: c.DNS.PublicIPv4, PublicIPv6: c.DNS.PublicIPv6, ConfGID: gid,
		},
		Eng: d.deps.Engine, Panel: d.panel, Script: d.deps.DNSScript, Log: d.log,
	}}
}

func (s *dnsSvc) State(ctx context.Context) any { return s.s.State(ctx) }

func (s *dnsSvc) Refresh(ctx context.Context) (any, error) {
	if err := s.s.Refresh(ctx); err != nil {
		if errors.Is(err, dnsnode.ErrPanel) {
			return nil, fmt.Errorf("%w: %v", api.ErrDNSPanel, err)
		}
		go s.report()
		return nil, err
	}
	st := s.s.State(ctx)
	go s.report()
	return st, nil
}

func (s *dnsSvc) report() {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = s.s.Report(ctx)
}

// startDNSOnly is Start op een node met NODE_ROLE=dns: geen servercontainers, routes, SFTP, egress-filter, relay,
// NPM of MariaDB. Wel de API (systeem, statistieken, uptime-probes, updates, DNS), de hello met de rol, de foutmeldingen
// en de secundaire nameserver.
func (d *Daemon) startDNSOnly() error {
	if err := os.MkdirAll(filepath.Join(d.cfg.DataDir, "state"), 0o711); err != nil {
		return err
	}
	if err := d.listen(d.api.Handler(), false); err != nil {
		return err
	}
	d.log.Info("daemon luistert (alleen DNS)", "tcp", d.tcpAddr, "socket", d.cfg.DaemonSocket, "version", d.deps.Version)
	d.wg.Add(1)
	go d.helloLoop()
	d.wg.Add(1)
	go d.errorLoop()
	if d.dns != nil {
		d.wg.Add(1)
		go d.dnsLoop()
	}
	return nil
}

func (d *Daemon) dnsLoop() {
	defer d.wg.Done()
	d.dns.s.Loop(d.stop, d.deps.DNSInterval)
}
