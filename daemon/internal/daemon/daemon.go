// Package daemon zet alle onderdelen in elkaar: config, Docker, manager, API, Router.
package daemon

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"panel/daemon/internal/api"
	"panel/daemon/internal/auth"
	"panel/daemon/internal/backup"
	"panel/daemon/internal/config"
	"panel/daemon/internal/dbadmin"
	"panel/daemon/internal/deploy"
	"panel/daemon/internal/dnsnode"
	"panel/daemon/internal/egress"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/hostcheck"
	"panel/daemon/internal/mail"
	"panel/daemon/internal/metrics"
	"panel/daemon/internal/nodeupdate"
	"panel/daemon/internal/panel"
	"panel/daemon/internal/paneldr"
	"panel/daemon/internal/pdns"
	"panel/daemon/internal/selfupdate"
	"panel/daemon/internal/server"
	"panel/daemon/internal/setupenv"
	"panel/daemon/internal/sftpd"
	"panel/daemon/internal/tlscert"
	"panel/daemon/internal/upgrade"
	"panel/daemon/internal/upnp"
	"panel/daemon/internal/webmail"
	"panel/daemon/proxy"
)

// Deps zijn de onderdelen die tests kunnen vervangen.
type Deps struct {
	Engine  engine.Engine
	Router  proxy.Router
	Log     *slog.Logger
	Version string
	// Commit: git-commit waaruit gebouwd (-X main.commit), voor /api/system.
	Commit string
	// Server-opties (tests zetten korte tijden).
	Server server.Config
	// Image stelt de image-updater af (Interval komt anders uit IMAGE_CHECK_INTERVAL).
	Image server.ImageConfig
	// Panel, als gezet, vervangt de standaard panel-client.
	Panel *panel.Client
	// BackupTool: het (statische) programma voor de testcontainer van een hersteltest; standaard de daemon zelf.
	// Tests zetten een gebouwde panel-daemon (de testbinary zelf kan dat niet).
	BackupTool string
	// WSAuthTimeout: tijd voor het eerste auth-bericht (standaard 10 s).
	WSAuthTimeout time.Duration
	// TerminalIdle: webterminal sluiten na zoveel tijd zonder invoer (standaard 15 min; tests korter).
	TerminalIdle time.Duration
	// SyncInterval voor Router.Sync (standaard 5 min) en HealthInterval (15 s).
	SyncInterval, HealthInterval time.Duration
	// MailCertInterval: certificaatbewaking van MAIL_HOSTNAME (standaard 1 min; mail/certwatch.go).
	MailCertInterval time.Duration
	// SFTPAddr vervangt ":$SFTP_PORT" (tests: 127.0.0.1:0). Leeg en SFTP_PORT 0 = geen SFTP.
	SFTPAddr string
	// FreeInterval: hoe vaak de vrije schijfruimte gecontroleerd wordt (standaard 15 s).
	FreeInterval time.Duration
	// Statfs vervangt server.FreeSpace (tests).
	Statfs func(string) (int64, int64, error)
	// SFTPFailDelay na een mislukte SFTP-login (standaard 1 s).
	SFTPFailDelay time.Duration
	// Updater vervangt de standaard (PANEL_URL + eigen binary); Restart vervangt SIGTERM naar het eigen proces.
	Updater *selfupdate.Updater
	// NodeUpdate vervangt de standaard node-update (tests: nep-systemd-run).
	NodeUpdate *nodeupdate.Service
	Restart    func()
	// HelloInterval: hoe vaak de hello herhaald wordt (standaard 5 min); HelloRetry: wachttijd na een mislukte hello (30 s).
	HelloInterval, HelloRetry time.Duration
	// DBWatchInterval: hoe vaak de MariaDB-beschikbaarheid gecontroleerd wordt (standaard 20 s).
	DBWatchInterval time.Duration
	// Relay (tests): CA's voor het certificaat van de edge, een eigen dial naar de edge, backoff,
	// ping-interval en hoe vaak de relay-config opnieuw bij het panel gehaald wordt (standaard 1 min).
	RelayRoots                       *x509.CertPool
	RelayDial                        func(ctx context.Context, network, addr string) (net.Conn, error)
	RelayMinBackoff, RelayMaxBackoff time.Duration
	RelayPing, RelayInterval         time.Duration
	// NPM (HTTP_MODE=npm, tests): HTTP-client naar NPM, hoe vaak de instellingen bij het panel gehaald worden
	// (standaard 1 min), en opties van proxy.NPM (Interval, CertRetry).
	NPMHTTPClient *http.Client
	NPMInterval   time.Duration
	// DNS (secundaire nameserver, tests): pad naar dns.sh, de runner ervan, de groep van knot.conf (nil = 53,
	// -1 = niet chownen) en hoe vaak de configuratie gehaald wordt (standaard 1 min).
	DNSScriptPath string
	DNSScript     dnsnode.ScriptRunner
	DNSConfGID    *int
	DNSInterval   time.Duration
	NPMOptions    proxy.NPMOptions
	// UPnPDiscover, UPnPLanIP en UPnPInterval (tests): nep-router, eigen adres en hoe vaak op gewijzigde poorten gelet wordt.
	UPnPDiscover func(ctx context.Context, lan string) (upnp.Gateway, error)
	UPnPLanIP    func() string
	UPnPInterval time.Duration
	// DeployGitImage vervangt deploy.DefaultGitImage; DeployAllowHTTP staat http://-repo's toe (alleen tests).
	DeployGitImage  string
	DeployAllowHTTP bool
	// Egress vervangt het egress-filter (tests). Nil: met echte Docker en Config.Egress.Enabled een
	// filter op de netwerkpool (egress.New); anders geen.
	Egress *egress.Firewall
	// EgressInterval: hoe vaak gecontroleerd wordt of het filter er nog staat (standaard 1 min).
	EgressInterval time.Duration
	// ErrorInterval: hoe vaak verzamelde fouten aan het panel doorgegeven worden (standaard 1 min).
	ErrorInterval time.Duration
}

// Daemon is een draaiende daemon.
type Daemon struct {
	webmail *webmail.Service
	// mail: de mailbeheerder (nil op een remote node); hier voor het opruimen van mailimports bij de start.
	mail   *mail.Service
	cfg    config.Config
	deps   Deps
	log    *slog.Logger
	panel  *panel.Client
	mgr    *server.Manager
	routes *api.Routes
	api    *api.API
	backup *backup.Service
	deploy *deploy.Service
	dbadm  *dbadmin.Admin
	sftp   *sftpd.Server
	relay  *relaySvc
	npm    *npmSvc
	upnp   *upnp.Service
	upnpUp upnpUptime
	dns    *dnsSvc
	egress *egress.Firewall
	cpu    metrics.CPUSampler

	healthy   atomic.Int32 // 0 onbekend, 1 gezond, 2 ongezond
	needSync  atomic.Bool
	httpSrv   []*http.Server
	tcpAddr   string
	stop      chan struct{}
	wg        sync.WaitGroup
	closeOnce sync.Once
}

// DiskQuotaMode: harde XFS-quota zijn not implemented yet (alleen gedetecteerd en gelogd).
const DiskQuotaMode = "soft"

// New bouwt de daemon; Start zet hem aan.
func New(cfg config.Config, deps Deps) (*Daemon, error) {
	if deps.Log == nil {
		deps.Log = slog.Default()
	}
	if deps.SyncInterval == 0 {
		deps.SyncInterval = 5 * time.Minute
	}
	if deps.HealthInterval == 0 {
		deps.HealthInterval = 15 * time.Second
	}
	d := &Daemon{cfg: cfg, deps: deps, log: deps.Log, stop: make(chan struct{})}
	// Achter Nginx Proxy Manager: de Caddy-Router inwikkelen (proxy hosts in NPM, SSL-status uit NPM).
	var npmRouter *proxy.NPM
	if cfg.HTTPMode == "npm" {
		if r, ok := deps.Router.(*proxy.NPM); ok {
			npmRouter = r
		} else {
			o := deps.NPMOptions
			o.Instance, o.DefaultForward = cfg.Instance, cfg.NPMCaddyAddr
			if o.HTTPClient == nil {
				o.HTTPClient = deps.NPMHTTPClient
			}
			o.OnStatus = func(proxy.NPMStatus) {
				if d.npm != nil {
					d.npm.report(true)
				}
			}
			npmRouter = proxy.NewNPM(deps.Router, o)
			deps.Router = npmRouter
		}
		d.deps = deps
	}
	d.panel = deps.Panel
	if d.panel == nil {
		d.panel = panel.New(cfg.PanelURL, cfg.NodeToken, deps.Log)
	}
	sc := deps.Server
	sc.DataDir = cfg.DataDir
	sc.Instance = cfg.Instance
	sc.ExtraLabels = cfg.ExtraLabels
	if sc.MariaDB == "" {
		sc.MariaDB = cfg.MariaDBContainer
	}
	if !sc.NetworkPool.IsValid() {
		sc.NetworkPool = cfg.NetworkPool
	}
	if sc.TerminalImage == "" {
		sc.TerminalImage = cfg.TerminalImage
	}
	d.mgr = server.NewManager(sc, deps.Engine, d.panel, deps.Log)
	d.egress = deps.Egress
	if _, real := deps.Engine.(*engine.Docker); d.egress == nil && real && (cfg.Egress.Enabled || egressWasOn(cfg.DataDir)) {
		// Ook als het filter uit staat maar eerder aan stond: dan ruimt Apply de keten op.
		d.egress = egress.New(egress.Config{Enabled: cfg.Egress.Enabled, Pool: sc.NetworkPool, Allow: cfg.Egress.Allow, Instance: cfg.Instance}, nil, deps.Log)
	}
	if d.egress != nil && d.egress.Enabled() {
		d.mgr.SetEgress(d.egress)
	}
	ic := deps.Image
	if ic.Interval == 0 {
		ic.Interval = cfg.ImageCheckInterval
	}
	d.mgr.EnableImageUpdates(d.panel, ic)
	routes, err := api.NewRoutes(filepath.Join(cfg.DataDir, "state", "routes.json"), deps.Router, d.mgr, deps.Log)
	if err != nil {
		return nil, fmt.Errorf("routes.json: %w", err)
	}
	d.routes = routes
	d.mgr.OnState(func(uuid, _ string) {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			d.routes.Refresh(ctx, uuid)
		}()
	})
	verifier := auth.NewVerifier(d.panel.JWKS, cfg.NodeDomain)
	d.backup = &backup.Service{Mgr: d.mgr, Rep: backupReporter{d.panel}, Log: deps.Log, ToolBinary: deps.BackupTool}
	upd := deps.Updater
	if upd == nil {
		upd = &selfupdate.Updater{PanelURL: cfg.PanelURL}
	}
	restart := deps.Restart
	if restart == nil {
		restart = func() { _ = syscall.Kill(os.Getpid(), syscall.SIGTERM) }
	}
	d.api = api.New(api.Options{DNSOnly: cfg.DNSOnly(), NodeToken: cfg.NodeToken, AllowedOrigins: cfg.AllowedOrigins(), AuthTimeout: deps.WSAuthTimeout, TerminalIdle: deps.TerminalIdle, Update: upd.Run, Restart: restart}, d.mgr, routes, verifier, d.systemInfo, deps.Log)
	d.api.SetBackups(d.backup)
	// Checklist na installatie: leest de host (/etc, timedatectl, systemctl is-active); zie internal/hostcheck.
	d.api.SetHostChecks(&hostcheck.Checker{MailHostname: cfg.Mail.Hostname})
	d.api.SetMetricsExtra(d.writeMetrics)
	gitImage := deps.DeployGitImage
	if gitImage == "" {
		gitImage = os.Getenv("DEPLOY_GIT_IMAGE")
	}
	d.deploy = &deploy.Service{Mgr: d.mgr, Rep: deployReporter{d.panel}, Log: deps.Log, GitImage: gitImage, AllowHTTP: deps.DeployAllowHTTP}
	d.api.SetDeploys(d.deploy)
	d.relay = newRelaySvc(d)
	d.api.SetRelay(d.relay)
	d.routes.SetExtra(d.relay.edge.Routes)
	d.routes.SetRelayed(d.relay.client.Active)
	d.npm = newNPMSvc(d, npmRouter)
	d.api.SetNPM(d.npm)
	lanIP := deps.UPnPLanIP
	if lanIP == nil {
		lanIP = outboundIP
	}
	d.upnp, err = upnp.New(upnp.Config{
		File: filepath.Join(cfg.DataDir, "state", "upnp.json"), ID: cfg.NodeDomain, Desired: d.upnpPorts, LanIP: lanIP,
		Block: []int{cfg.DaemonPort}, Discover: deps.UPnPDiscover, Interval: deps.UPnPInterval, Log: deps.Log,
	})
	if err != nil {
		return nil, fmt.Errorf("upnp.json: %w", err)
	}
	d.api.SetUPnP(d.upnp)
	// Secundaire nameserver: niet op de panelmachine zelf (daar draait de primaire).
	if cfg.PanelRepoDir == "" || d.deps.DNSScriptPath != "" {
		d.dns = newDNSSvc(d)
		d.api.SetDNS(d.dns)
	}
	if cfg.PanelRepoDir == "" {
		// Remote node (join.sh): bijwerken naar de panelrelease via deploy/node-update.sh (systemd-run).
		nu := deps.NodeUpdate
		if nu == nil {
			nu = &nodeupdate.Service{PanelURL: cfg.PanelURL, StateDir: filepath.Join(cfg.DataDir, "node-update"), EnvFile: cfg.Mail.EnvFile}
		}
		d.api.SetNodeUpdate(nu)
	}
	if cfg.PanelRepoDir != "" {
		d.api.SetUpgrade(&upgrade.Service{RepoDir: cfg.PanelRepoDir, UpgradeDir: filepath.Join(cfg.DataDir, "upgrade")})
		// Eigen DNS-server (compose-profiel dns): alleen aan/uit via deploy/dns.sh; zie docs/dns.md.
		d.api.SetPDNS(&pdns.Service{RepoDir: cfg.PanelRepoDir, EnvFile: cfg.Mail.EnvFile})
		d.api.SetPanelBackups(&paneldr.Service{RepoDir: cfg.PanelRepoDir, EnvFile: cfg.Mail.EnvFile, TmpDir: filepath.Join(cfg.DataDir, "tmp")})
		// panel.env vanuit het panel (wizard / Admin > Instellingen). De mailmodule leest MAIL_* zelf live uit het
		// bestand; de rest van de daemonconfig zet het apply-script zo nodig door met een herstart.
		d.api.SetPanelEnv(&setupenv.Service{EnvFile: cfg.Mail.EnvFile, RepoDir: cfg.PanelRepoDir, OnChange: func(ch map[string]string) {
			for k, v := range ch {
				deps.Log.Info("panel.env changed by the panel", "key", k, "value", v)
			}
		}})
	}
	if dk, ok := deps.Engine.(*engine.Docker); ok && cfg.PanelRepoDir != "" {
		// Mail alleen op de lokale node (die heeft de panel-checkout en de compose-stack).
		ms := mail.New(mailConfig(cfg), mail.NewDockerAdapter(dk), deps.Log)
		ms.Engine = &importEngine{d: dk, mgr: d.mgr, egress: d.egress}
		ms.ToolBinary = deps.BackupTool
		d.mail = ms
		d.api.SetMail(ms)
		// Autoconfig-/autodiscover-routes van maildomeinen: alleen als deze Caddy zelf certificaten haalt.
		d.routes.SetMailAutoconfig(cfg.HTTPMode == "direct")
		// Certificaat van MAIL_HOSTNAME: Caddy opnieuw laten laden als het ontbreekt terwijl de DNS klopt (alleen als
		// deze Caddy zelf certificaten haalt), en postfix/dovecot herladen bij een nieuw certificaat (mail/certwatch.go).
		if rl, ok := deps.Router.(proxy.Reloader); ok && cfg.HTTPMode == "direct" {
			ms.CaddyReload = rl.Reload
		}
		d.webmail = webmail.New(webmail.Config{
			Hostname:       ms.Hostname,
			MasterPassword: func() string { return ms.EnvValue("MAIL_MASTER_PASSWORD", cfg.Mail.MasterPassword) },
			IMAPAddr:       cfg.Mail.IMAPAddr, SubmissionAddr: cfg.Mail.SubmissionAddr, Insecure: cfg.Mail.IMAPInsecure,
		}, ms, deps.Log)
		d.api.SetWebmail(d.webmail)
	}
	if cfg.MariaDBRootPassword != "" {
		d.dbadm = &dbadmin.Admin{Eng: deps.Engine, Container: cfg.MariaDBContainer, RootPassword: cfg.MariaDBRootPassword}
		d.api.SetDBAdmin(d.dbadm, cfg.MariaDBContainer)
	}
	return d, nil
}

func (d *Daemon) sftpAddr() string {
	if d.deps.SFTPAddr != "" {
		return d.deps.SFTPAddr
	}
	if d.cfg.SFTPPort == 0 {
		return ""
	}
	return ":" + strconv.Itoa(d.cfg.SFTPPort)
}

// SFTPAddr is het adres van de SFTP-server ("" als die uit staat).
func (d *Daemon) SFTPAddr() string {
	if d.sftp == nil {
		return ""
	}
	return d.sftp.Addr()
}

// Manager geeft de servermanager (voor tests).
func (d *Daemon) Manager() *server.Manager { return d.mgr }

// Handler geeft de HTTP-handler (voor tests).
func (d *Daemon) Handler() http.Handler { return d.api.Handler() }

// TCPAddr is het adres waarop de daemon via TCP luistert.
func (d *Daemon) TCPAddr() string { return d.tcpAddr }

// Start herstelt de staat, synchroniseert de routes en begint te luisteren.
func (d *Daemon) Start(ctx context.Context) error {
	for _, dir := range []string{filepath.Join(d.cfg.DataDir, "volumes"), filepath.Join(d.cfg.DataDir, "state", "servers")} {
		if err := os.MkdirAll(dir, 0o711); err != nil {
			return err
		}
	}
	if d.panel != nil {
		d.panel.NodeRole = d.cfg.Role
	}
	if d.cfg.DNSOnly() {
		return d.startDNSOnly()
	}
	d.applyEgress(ctx)
	if err := d.mgr.Recover(ctx); err != nil {
		return fmt.Errorf("staat herstellen: %w", err)
	}
	d.mgr.ReconcileNetworks(ctx)
	d.deploy.Cleanup(ctx)
	if d.mail != nil {
		d.mail.CleanupImports(ctx)
	}
	d.mgr.StartImageUpdates()
	h := d.api.Handler()
	d.relay.client.API = h
	// Laatst bekende relay-config (edge-routes en tunnel), vóór de eerste Sync.
	d.relay.load()
	if err := d.routes.Sync(ctx); err != nil {
		d.log.Warn("syncing routes failed", "err", err)
		d.needSync.Store(true)
	}

	if err := d.listen(h, true); err != nil {
		return err
	}
	d.log.Info("daemon luistert", "tcp", d.tcpAddr, "socket", d.cfg.DaemonSocket, "version", d.deps.Version, "servers", d.mgr.Count())

	if addr := d.sftpAddr(); addr != "" {
		key, err := sftpd.LoadHostKey(filepath.Join(d.cfg.DataDir, "state", "sftp_host_ed25519_key"))
		if err != nil {
			return fmt.Errorf("sftp-hostsleutel: %w", err)
		}
		d.sftp = &sftpd.Server{Auth: d.panel, Servers: d.mgr, Log: d.log, Config: sftpd.Config{FailDelay: d.deps.SFTPFailDelay}}
		if err := d.sftp.Start(addr, key); err != nil {
			return fmt.Errorf("sftp: %w", err)
		}
		d.log.Info("sftp luistert", "addr", d.sftp.Addr())
	}

	if server.DetectXFSPrjquota(filepath.Join(d.cfg.DataDir, "volumes")) {
		d.log.Warn("XFS met prjquota gedetecteerd; harde quota zijn not implemented yet, de daemon gebruikt de softe limiet")
	}
	fi := d.deps.FreeInterval
	if fi == 0 {
		fi = 15 * time.Second
	}
	go d.mgr.FreeWatch(fi, d.deps.Statfs)

	hasDB := d.hasMariaDB()
	d.wg.Add(1)
	go d.helloLoop()
	if d.dbadm != nil {
		d.wg.Add(1)
		go d.mariaDBWatch(hasDB)
	}
	d.wg.Add(1)
	go d.routerLoop()
	d.wg.Add(1)
	go d.errorLoop()
	d.wg.Add(1)
	go d.relay.loop()
	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		d.upnp.Loop(d.stop)
	}()
	if d.npm.router != nil {
		d.wg.Add(1)
		go d.npm.loop()
	}
	if d.dns != nil {
		d.wg.Add(1)
		go d.dnsLoop()
	}
	if d.mail != nil {
		ctx, cancel := context.WithCancel(context.Background())
		d.wg.Add(1)
		go func() {
			defer d.wg.Done()
			defer cancel()
			go func() { <-d.stop; cancel() }()
			d.mail.RunCertWatch(ctx, d.deps.MailCertInterval)
		}()
	}
	return nil
}

// NPMRouter is de NPM-koppeling (nil buiten HTTP_MODE=npm; tests).
func (d *Daemon) NPMRouter() *proxy.NPM { return d.npm.router }

// RelayRefresh haalt de relay-config nu op (tests).
func (d *Daemon) RelayRefresh(ctx context.Context) error { return d.relay.Refresh(ctx) }

func listenUnix(p string) (net.Listener, error) {
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return nil, err
	}
	if fi, err := os.Lstat(p); err == nil {
		if fi.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("already exists and is not a socket")
		}
		_ = os.Remove(p)
	}
	ln, err := net.Listen("unix", p)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(p, 0o660); err != nil {
		ln.Close()
		return nil, err
	}
	return ln, nil
}

func (d *Daemon) serve(ln net.Listener, h http.Handler) {
	srv := &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}
	d.httpSrv = append(d.httpSrv, srv)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			d.log.Error("http server stopped", "err", err)
		}
	}()
}

func (d *Daemon) routerLoop() {
	defer d.wg.Done()
	syncT := time.NewTicker(d.deps.SyncInterval)
	defer syncT.Stop()
	hc, hasHealth := d.deps.Router.(proxy.HealthChecker)
	healthT := time.NewTicker(d.deps.HealthInterval)
	defer healthT.Stop()
	if !hasHealth {
		healthT.Stop()
	}
	doSync := func(why string) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := d.routes.Sync(ctx); err != nil {
			d.log.Warn("syncing routes failed", "why", why, "err", err)
			d.needSync.Store(true)
			return
		}
		d.needSync.Store(false)
	}
	for {
		select {
		case <-d.stop:
			return
		case <-syncT.C:
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			d.mgr.ReconcileNetworks(ctx)
			cancel()
			doSync("periodiek")
		case <-healthT.C:
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err := hc.Healthy(ctx)
			cancel()
			if err != nil {
				if d.healthy.Swap(2) != 2 {
					d.log.Warn("Caddy ongezond", "err", err)
					metrics.Errors.Report("caddy_unhealthy", err.Error(), "")
				}
				d.needSync.Store(true)
				continue
			}
			d.healthy.Store(1)
			if d.needSync.Load() {
				doSync("Caddy weer gezond")
			}
		}
	}
}

// Shutdown stopt de API en achtergrondtaken. Containers blijven draaien.
func (d *Daemon) Shutdown(ctx context.Context) {
	d.closeOnce.Do(func() {
		close(d.stop)
		d.relay.close()
		d.api.CloseAll()
		if d.webmail != nil {
			d.webmail.Close()
		}
		if d.sftp != nil {
			d.sftp.Close()
		}
		for _, s := range d.httpSrv {
			_ = s.Shutdown(ctx)
		}
		d.mgr.Close()
		d.wg.Wait()
		if d.cfg.DaemonSocket != "" {
			_ = os.Remove(d.cfg.DaemonSocket)
		}
		if d.cfg.RelaySocket != "" {
			_ = os.Remove(d.cfg.RelaySocket)
		}
	})
}

func (d *Daemon) systemInfo(ctx context.Context) api.SystemInfo {
	si := api.SystemInfo{
		Version:       d.deps.Version,
		Commit:        d.deps.Commit,
		DiskQuotaMode: DiskQuotaMode,
		CPUCount:      runtime.NumCPU(),
		ServerCount:   d.mgr.Count(),
		LanIP:         outboundIP(),
	}
	si.MemoryTotalBytes, si.MemoryUsedBytes = memInfo()
	if pct, ok := d.cpu.Percent(); ok {
		si.CPUUsedPct = &pct
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(d.cfg.DataDir, &st); err == nil {
		si.DiskTotalBytes = int64(st.Blocks) * int64(st.Bsize)
		si.DiskFreeBytes = int64(st.Bavail) * int64(st.Bsize)
	}
	vctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if v, err := d.deps.Engine.Version(vctx); err == nil {
		si.DockerVersion = v
	} else {
		si.DockerVersion = "unavailable"
	}
	if _, ok := d.deps.Router.(proxy.HealthChecker); ok {
		h := d.healthy.Load() != 2
		si.CaddyHealthy = &h
	}
	return si
}

// outboundIP: het bronadres dat de kernel kiest voor verkeer naar buiten (UDP-"connect" stuurt geen pakket).
// Achter een thuisrouter is dat het LAN-adres waar port-forwards naartoe moeten.
func outboundIP() string {
	c, err := net.Dial("udp4", "192.0.2.1:9")
	if err != nil {
		return ""
	}
	defer c.Close()
	if a, ok := c.LocalAddr().(*net.UDPAddr); ok && a.IP != nil && !a.IP.IsUnspecified() {
		return a.IP.String()
	}
	return ""
}

func memInfo() (total, used int64) {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0, 0
	}
	defer f.Close()
	var avail int64
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 2 {
			continue
		}
		v, _ := strconv.ParseInt(fields[1], 10, 64)
		switch fields[0] {
		case "MemTotal:":
			total = v * 1024
		case "MemAvailable:":
			avail = v * 1024
		}
	}
	return total, total - avail
}

// hasMariaDB: de lokale MariaDB bestaat, het rootwachtwoord is bekend en hij antwoordt.
func (d *Daemon) hasMariaDB() bool {
	if d.dbadm == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return d.dbadm.Status(ctx) == nil
}

// mariaDBWatch meldt zich opnieuw bij het panel als de MariaDB (de)bereikbaar wordt, bv. omdat compose
// hem pas na de daemon startte.
func (d *Daemon) mariaDBWatch(announced bool) {
	defer d.wg.Done()
	iv := d.deps.DBWatchInterval
	if iv == 0 {
		iv = 20 * time.Second
	}
	t := time.NewTicker(iv)
	defer t.Stop()
	for {
		select {
		case <-d.stop:
			return
		case <-t.C:
		}
		if now := d.hasMariaDB(); now != announced {
			announced = now
			d.log.Info("mariadb availability changed", "available", now)
			d.panel.Hello(d.deps.Version, DiskQuotaMode, now)
		}
	}
}

// helloLoop meldt de daemon bij het panel: meteen bij de start en daarna periodiek (idempotent aan de panelkant).
// Mislukt een hello (panel nog niet gestart, bv. omdat install.sh de daemon eerder herstart dan de stack, of een
// storing), dan volgt na HelloRetry een nieuwe poging, dus kort nadat het panel weer antwoordt.
func (d *Daemon) helloLoop() {
	defer d.wg.Done()
	every, retry := d.deps.HelloInterval, d.deps.HelloRetry
	if every == 0 {
		every = 5 * time.Minute
	}
	if retry == 0 {
		retry = 30 * time.Second
	}
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		err := d.panel.HelloNow(ctx, d.deps.Version, DiskQuotaMode, d.hasMariaDB())
		cancel()
		wait := every
		if err != nil {
			d.log.Warn("hello to panel failed; retrying", "err", err)
			wait = retry
		}
		select {
		case <-d.stop:
			return
		case <-time.After(wait):
		}
	}
}

// backupReporter koppelt backup.Reporter aan de panel-client (de andere Report*-methoden komen van de client zelf).
type backupReporter struct{ *panel.Client }

func (r backupReporter) ReportBackup(id int, ok bool, s backup.Sums, errMsg string) {
	r.Client.ReportBackup(id, ok, s.SHA256, s.MD5, s.Size, errMsg)
}

// deployReporter koppelt deploy.Reporter aan de panel-client.
type deployReporter struct{ c *panel.Client }

func (r deployReporter) ReportDeploy(id int, res deploy.Result) { r.c.ReportDeploy(id, res) }

func mailConfig(cfg config.Config) mail.Config {
	m := cfg.Mail
	return mail.Config{
		Hostname: m.Hostname, PublicIPv4: m.PublicIPv4, PublicIPv6: m.PublicIPv6, Instance: cfg.Instance,
		RepoDir: cfg.PanelRepoDir, EnvFile: m.EnvFile,
		Postfix: m.Postfix, Dovecot: m.Dovecot, Rspamd: m.Rspamd, Unbound: m.Unbound,
		DKIMDir: m.DKIMDir, DKIMOwner: m.DKIMOwner, VmailDir: m.VmailDir,
		CaddyTLSAddr: cfg.CaddyTLSAddr, DNSBLResolver: m.DNSBLResolver, NTPServer: m.NTPServer, DiskPath: m.DiskPath,
		TmpDir: filepath.Join(cfg.DataDir, "tmp"), ImportImage: m.ImportImage,
	}
}

// egressMarker bestaat zolang het egress-filter aan staat; zo weet de daemon na het uitzetten
// dat hij een oude keten moet opruimen (en raakt hij iptables anders nooit aan).
func egressMarker(dataDir string) string { return filepath.Join(dataDir, "state", "egress-filter") }

func egressWasOn(dataDir string) bool {
	_, err := os.Stat(egressMarker(dataDir))
	return err == nil
}

// applyEgress zet het egress-filter vóór het herstellen van de servers en houdt het daarna
// in de gaten. Een fout is niet fataal (bijvoorbeeld geen iptables of geen DOCKER-USER-keten
// bij de nftables-backend van Docker): dan een waarschuwing en draait alles zoals voorheen.
func (d *Daemon) applyEgress(ctx context.Context) {
	fw := d.egress
	if fw == nil {
		return
	}
	err := fw.Apply(ctx)
	if fw.Enabled() {
		metrics.Egress(err)
	}
	if err != nil {
		d.log.Warn("egress filter not applied; containers can reach the host and private networks", "chain", fw.Chain(), "err", err)
	} else if fw.Enabled() {
		d.log.Info("egress filter active", "chain", fw.Chain())
	}
	marker := egressMarker(d.cfg.DataDir)
	if !fw.Enabled() {
		_ = os.Remove(marker)
		return
	}
	_ = os.MkdirAll(filepath.Dir(marker), 0o711)
	_ = os.WriteFile(marker, []byte(fw.Chain()+"\n"), 0o600)
	interval := d.deps.EgressInterval
	if interval == 0 {
		interval = time.Minute
	}
	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		wctx, cancel := context.WithCancel(context.Background())
		go func() { <-d.stop; cancel() }()
		fw.Watch(wctx, interval)
	}()
}

// errorLoop geeft verzamelde fouten (Caddy, egress-filter, …) periodiek door aan het panel (foutenoverzicht).
// Mislukt dat, dan blijven ze in de buffer voor de volgende keer.
func (d *Daemon) errorLoop() {
	defer d.wg.Done()
	iv := d.deps.ErrorInterval
	if iv == 0 {
		iv = time.Minute
	}
	t := time.NewTicker(iv)
	defer t.Stop()
	for {
		select {
		case <-d.stop:
			return
		case <-t.C:
		}
		d.flushErrors()
	}
}

func (d *Daemon) flushErrors() {
	entries := metrics.Errors.Drain()
	if len(entries) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := d.panel.ReportErrors(ctx, entries); err != nil {
		d.log.Debug("reporting errors to the panel failed", "err", err)
		metrics.Errors.Restore(entries)
	}
}

// writeMetrics: daemonbrede regels voor /api/metrics (egress-filter).
func (d *Daemon) writeMetrics(m *metrics.Writer) {
	on := 0.0
	if d.egress != nil && d.egress.Enabled() {
		on = 1
	}
	m.Gauge("panel_daemon_egress_enabled", "1 if the egress filter is switched on.", on, nil)
}

// listen opent de API op de unix-socket, 127.0.0.1:DAEMON_PORT en (DAEMON_TLS_PORT) https voor het node-domein;
// met relay ook de relay-socket.
func (d *Daemon) listen(h http.Handler, relay bool) error {
	if d.cfg.DaemonSocket != "" {
		ln, err := listenUnix(d.cfg.DaemonSocket)
		if err != nil {
			return fmt.Errorf("unix-socket %s: %w", d.cfg.DaemonSocket, err)
		}
		d.serve(ln, h)
	}
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(d.cfg.DaemonPort)))
	if err != nil {
		return fmt.Errorf("tcp: %w", err)
	}
	d.tcpAddr = ln.Addr().String()
	d.serve(ln, h)
	if relay && d.cfg.RelaySocket != "" {
		rln, err := listenUnix(d.cfg.RelaySocket)
		if err != nil {
			return fmt.Errorf("relay-socket %s: %w", d.cfg.RelaySocket, err)
		}
		d.serve(rln, d.relay.edge)
	}
	if d.cfg.TLSPort > 0 {
		m := &tlscert.Manager{
			Domain: d.cfg.NodeDomain, Email: d.cfg.ACMEEmail, Directory: d.cfg.ACMEDirectory,
			Dir: filepath.Join(d.cfg.DataDir, "state", "tls"), DNS: tlscert.PanelDNS{Do: d.panel.ACMEDNS}, Log: d.log,
		}
		m.Load()
		tln, err := tls.Listen("tcp", net.JoinHostPort("", strconv.Itoa(d.cfg.TLSPort)), &tls.Config{GetCertificate: m.GetCertificate, MinVersion: tls.VersionTLS12})
		if err != nil {
			return fmt.Errorf("tls %d: %w", d.cfg.TLSPort, err)
		}
		d.serve(tln, h)
		d.wg.Add(1)
		go func() {
			defer d.wg.Done()
			ctx, cancel := context.WithCancel(context.Background())
			go func() { <-d.stop; cancel() }()
			m.Run(ctx)
		}()
		d.log.Info("https listener for the node domain", "port", d.cfg.TLSPort)
	}
	return nil
}
