package mail

// Mail importeren van een oude provider (docs/mail.md, "Mail importeren").
//
// Per import een tijdelijke container met imapsync (MAIL_IMPORT_IMAGE) op een eigen netwerk
// `panel-mailimport-<id>-<hex>` met een subnet uit de netwerkpool. panel-dovecot wordt tijdelijk aan dat netwerk
// gekoppeld (alleen `network connect/disconnect`; Dovecot zelf verandert niet). Met het egress-filter aan mag de
// container uitsluitend naar de opgegeven IMAP-host:poort en naar Dovecot op het eigen netwerk; geen DNS (de daemon
// zoekt de host vooraf op en geeft hem via /etc/hosts mee), geen andere hosts, geen gepubliceerde poorten.
// Wachtwoorden staan in twee bestanden (0400, eigenaar de imapsync-gebruiker) in een tijdelijke map die read-only
// gemount wordt; nooit in argv of env. De container logt bij Dovecot in als de mailbox met een tijdelijk token
// (mail.v_import_logins in het panel). Opnieuw uitvoeren is veilig: imapsync kopieert alleen wat er nog niet is.

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"panel/daemon/internal/egress"
	"panel/daemon/internal/engine"
)

// DefaultImportImage is de imapsync-image (vaste versie; MAIL_IMPORT_IMAGE overschrijft hem).
const DefaultImportImage = "gilleslamiral/imapsync:2.326"

// RoleImport is panel.role van importcontainers en -netwerken.
const RoleImport = "mail-import"

// LabelImportID is het label met het import-id.
const LabelImportID = "panel.import_id"

// ImportEngine is wat een mailimport van Docker en het egress-filter nodig heeft (de daemon koppelt de echte; tests
// faken het).
type ImportEngine interface {
	// CreatePoolNetwork maakt een bridge-netwerk met een subnet uit de netwerkpool en geeft dat subnet.
	CreatePoolNetwork(ctx context.Context, name string, labels map[string]string) (netip.Prefix, error)
	RemoveNetwork(ctx context.Context, name string) error
	ConnectNetwork(ctx context.Context, network, container string) error
	DisconnectNetwork(ctx context.Context, network, container string) error
	EnsureImage(ctx context.Context, image string) error
	Create(ctx context.Context, c engine.ContainerConfig) (string, error)
	Start(ctx context.Context, id string) error
	Wait(ctx context.Context, id string) (int, error)
	Logs(ctx context.Context, id string, follow bool) (io.ReadCloser, error)
	Remove(ctx context.Context, id string) error
	// RestrictEgress: src mag alleen naar dsts (zie egress.Firewall.RestrictTemp); egress.ErrNotRestricted = filter uit.
	RestrictEgress(ctx context.Context, src netip.Prefix, dsts []netip.AddrPort) (func(), error)
	// Leftovers geeft containers en netwerken met deze labels (opruimen na een herstart).
	ListContainers(ctx context.Context, labels map[string]string) ([]engine.ContainerSummary, error)
	ListNetworks(ctx context.Context, labels map[string]string) ([]engine.NetworkInfo, error)
	// Resolve zoekt een hostnaam op (IPv4).
	Resolve(ctx context.Context, host string) ([]netip.Addr, error)
}

// ImportRequest is MailImportRequest uit openapi.yaml.
type ImportRequest struct {
	Address      string `json:"address"`
	Host         string `json:"host"`
	Port         int    `json:"port"`
	Security     string `json:"security"`
	Username     string `json:"username"`
	Password     string `json:"password"`
	DestPassword string `json:"dest_password"`
}

// String houdt de wachtwoorden uit logs.
func (ImportRequest) String() string { return "ImportRequest{…}" }

var (
	reImportHost = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$|^\d{1,3}(?:\.\d{1,3}){3}$`)
	reToken      = regexp.MustCompile(`^[A-Za-z0-9_-]{32,128}$`)
)

// ErrImportHostForbidden: de bron is een privé-, loopback- of eigen adres.
var ErrImportHostForbidden = errors.New("import source resolves to a private or local address")

func (s *Service) importLabels(id int) map[string]string {
	return map[string]string{"panel.managed": "true", "panel.instance": s.cfg.Instance, "panel.role": RoleImport, LabelImportID: strconv.Itoa(id)}
}

// StartImport controleert het verzoek en start de import op de achtergrond.
func (s *Service) StartImport(id int, req ImportRequest) error {
	if s.Engine == nil {
		return fmt.Errorf("%w: imports need a container engine", ErrNoCompose)
	}
	req.Address, req.Host = lower(req.Address), lower(req.Host)
	if !ValidAddress(req.Address) || !reImportHost.MatchString(req.Host) || req.Port < 1 || req.Port > 65535 ||
		(req.Security != "ssl" && req.Security != "starttls") || req.Username == "" || len(req.Username) > 254 ||
		strings.ContainsAny(req.Username, "\r\n\x00") || req.Password == "" || len(req.Password) > 500 ||
		strings.ContainsAny(req.Password, "\r\n\x00") || !reToken.MatchString(req.DestPassword) {
		return fmt.Errorf("%w: import request", ErrInvalid)
	}
	h := s.Hostname()
	if h == "" {
		return ErrNotConfigured
	}
	if req.Host == h || req.Host == "localhost" {
		return ErrImportHostForbidden
	}
	if _, err := s.container(context.Background(), s.cfg.Dovecot); err != nil {
		return err
	}
	return s.startJob(JobImport, id, 24*time.Hour, func(ctx context.Context, j *job) error {
		j.log = newRingLog(64 << 10)
		j.update(func(st *JobStatus) { st.Progress = &ImportProgress{} })
		return s.runImport(ctx, id, j, req)
	})
}

func (s *Service) runImport(ctx context.Context, id int, j *job, req ImportRequest) error {
	eng := s.Engine
	scrub := func(line string) string {
		for _, p := range []string{req.Password, req.DestPassword} {
			if len(p) >= 3 {
				line = strings.ReplaceAll(line, p, "***")
			}
		}
		return line
	}
	logf := func(format string, a ...any) { j.log.add(scrub(fmt.Sprintf(format, a...))) }

	// Bron opzoeken: alleen publieke IPv4-adressen.
	var ips []netip.Addr
	if ip, err := netip.ParseAddr(req.Host); err == nil {
		ips = []netip.Addr{ip}
	} else {
		rctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		ips, err = eng.Resolve(rctx, req.Host)
		cancel()
		if err != nil || len(ips) == 0 {
			return fmt.Errorf("resolving %s failed", req.Host)
		}
	}
	ip := ips[0].Unmap()
	if !ip.Is4() || (egress.IsBlocked(ip) && !s.cfg.ImportAllowPrivate) || ip.IsUnspecified() || ip.IsMulticast() || ip.IsLinkLocalUnicast() {
		return ErrImportHostForbidden
	}
	logf("panel: source %s (%s) port %d, %s", req.Host, ip, req.Port, req.Security)

	if err := eng.EnsureImage(ctx, s.cfg.ImportImage); err != nil {
		return fmt.Errorf("image %s: %w", s.cfg.ImportImage, err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	name := "panel-mailimport-" + strconv.Itoa(id) + "-" + hex.EncodeToString(rnd[:])
	labels := s.importLabels(id)
	bg := context.WithoutCancel(ctx)

	subnet, err := eng.CreatePoolNetwork(ctx, name, labels)
	if err != nil {
		return fmt.Errorf("network: %w", err)
	}
	defer func() {
		rctx, cancel := context.WithTimeout(bg, 30*time.Second)
		defer cancel()
		_ = eng.DisconnectNetwork(rctx, name, s.cfg.Dovecot)
		if err := eng.RemoveNetwork(rctx, name); err != nil {
			s.log.Warn("mail import: removing network failed", "network", name, "err", err)
		}
	}()
	release, rerr := eng.RestrictEgress(ctx, subnet, []netip.AddrPort{netip.AddrPortFrom(ip, uint16(req.Port))})
	switch {
	case rerr == nil:
		defer release()
		j.update(func(st *JobStatus) { st.EgressRestricted = true })
	case errors.Is(rerr, egress.ErrNotRestricted):
		logf("panel: egress filter is off; the import container is not restricted to %s", req.Host)
	default:
		return fmt.Errorf("egress restriction: %w", rerr)
	}
	if err := eng.ConnectNetwork(ctx, name, s.cfg.Dovecot); err != nil {
		return fmt.Errorf("attaching %s: %w", s.cfg.Dovecot, err)
	}

	// Wachtwoordbestanden (0400, eigenaar de imapsync-gebruiker), map read-only gemount.
	if err := os.MkdirAll(s.cfg.TmpDir, 0o700); err != nil {
		return err
	}
	dir, err := os.MkdirTemp(s.cfg.TmpDir, "mail-import-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	uid, gid := 65534, 65534
	if u, g, ok := strings.Cut(s.cfg.ImportUser, ":"); ok {
		uid, _ = strconv.Atoi(u)
		gid, _ = strconv.Atoi(g)
	}
	for f, pw := range map[string]string{"p1": req.Password, "p2": req.DestPassword} {
		p := filepath.Join(dir, f)
		if err := os.WriteFile(p, []byte(pw+"\n"), 0o400); err != nil {
			return err
		}
		_ = os.Chown(p, uid, gid)
	}
	_ = os.Chown(dir, uid, gid)
	_ = os.Chmod(dir, 0o500)

	sec1 := "--ssl1"
	if req.Security == "starttls" {
		sec1 = "--tls1"
	}
	cmd := []string{
		"imapsync",
		"--host1", req.Host, "--port1", strconv.Itoa(req.Port), sec1, "--user1", req.Username, "--passfile1", "/secrets/p1",
		"--host2", s.cfg.Dovecot, "--port2", "993", "--ssl2", "--user2", req.Address, "--passfile2", "/secrets/p2",
		"--automap", "--syncinternaldates", "--nolog", "--noreleasecheck", "--addheader",
		"--exclude", "^Shared/", "--timeout1", "120", "--timeout2", "120",
	}
	cid, err := eng.Create(ctx, engine.ContainerConfig{
		Name: name, Image: s.cfg.ImportImage, Cmd: cmd, Labels: labels, User: s.cfg.ImportUser,
		Mounts:         []engine.Mount{{Source: dir, Target: "/secrets", ReadOnly: true}},
		ReadOnlyRootfs: true, Tmpfs: map[string]string{"/tmp": "rw,size=64m", "/var/tmp": "rw,size=16m"},
		CapDrop: []string{"ALL"}, SecurityOpt: []string{"no-new-privileges"},
		Resources:   engine.Resources{Memory: 512 << 20, MemorySwap: 512 << 20, PidsLimit: 64, NanoCPUs: 1_000_000_000},
		NetworkMode: name, ExtraHosts: []string{req.Host + ":" + ip.String()}, Init: true,
	})
	if err != nil {
		return fmt.Errorf("creating container: %w", err)
	}
	defer func() {
		rctx, cancel := context.WithTimeout(bg, 30*time.Second)
		defer cancel()
		_ = eng.Remove(rctx, cid)
	}()
	if err := eng.Start(ctx, cid); err != nil {
		return fmt.Errorf("starting container: %w", err)
	}
	logsDone := make(chan struct{})
	go func() {
		defer close(logsDone)
		rc, err := eng.Logs(bg, cid, true)
		if err != nil {
			return
		}
		defer rc.Close()
		sc := bufio.NewScanner(rc)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			line := scrub(strings.TrimRight(sc.Text(), "\r"))
			j.log.add(line)
			j.update(func(st *JobStatus) { parseImapsyncLine(line, st.Progress) })
		}
	}()
	code, werr := eng.Wait(ctx, cid)
	if werr != nil && ctx.Err() != nil {
		rctx, cancel := context.WithTimeout(bg, 30*time.Second)
		_ = eng.Remove(rctx, cid) // annuleren: container weg (de Logs-stroom eindigt dan ook)
		cancel()
		<-logsDone
		return ctx.Err()
	}
	select {
	case <-logsDone:
	case <-time.After(10 * time.Second):
	}
	if werr != nil {
		return werr
	}
	if code != 0 {
		return fmt.Errorf("imapsync exited with %d: %s", code, imapsyncError(j.log.String()))
	}
	return nil
}

var (
	reCopied      = regexp.MustCompile(`^msg \S.* \{(\d+)\}\s+copied to `)
	reTransferred = regexp.MustCompile(`^Messages transferred\s*:\s*(\d+)`)
	reSkipped     = regexp.MustCompile(`^Messages skipped\s*:\s*(\d+)`)
	reBytes       = regexp.MustCompile(`^Total bytes transferred\s*:\s*(\d+)`)
	reHost1Msgs   = regexp.MustCompile(`^Host1 Nb messages\s*:\s*(\d+)`)
	reFolders     = regexp.MustCompile(`^Host1 Nb folders\s*:\s*(\d+)`)
	reFolderSync  = regexp.MustCompile(`^Folder\s+(\d+)/(\d+)\s`)
	reHost1Folder = regexp.MustCompile(`^Host1: folder \[.*\] has (\d+) messages`)
)

// parseImapsyncLine werkt de tellers bij met één regel imapsync-uitvoer (best effort; de eindtotalen gaan voor).
func parseImapsyncLine(line string, p *ImportProgress) {
	if p == nil {
		return
	}
	atoi := func(s string) int { n, _ := strconv.Atoi(s); return n }
	switch {
	case reCopied.MatchString(line):
		m := reCopied.FindStringSubmatch(line)
		p.MessagesTransferred++
		n, _ := strconv.ParseInt(m[1], 10, 64)
		p.BytesTransferred += n
	case reTransferred.MatchString(line):
		p.MessagesTransferred = atoi(reTransferred.FindStringSubmatch(line)[1])
	case reSkipped.MatchString(line):
		p.MessagesSkipped = atoi(reSkipped.FindStringSubmatch(line)[1])
	case reBytes.MatchString(line):
		n, _ := strconv.ParseInt(reBytes.FindStringSubmatch(line)[1], 10, 64)
		p.BytesTransferred = n
	case reHost1Msgs.MatchString(line):
		p.MessagesTotal = atoi(reHost1Msgs.FindStringSubmatch(line)[1])
	case reFolders.MatchString(line):
		p.FoldersTotal = atoi(reFolders.FindStringSubmatch(line)[1])
	case reFolderSync.MatchString(line):
		m := reFolderSync.FindStringSubmatch(line)
		p.FoldersDone, p.FoldersTotal = atoi(m[1]), atoi(m[2])
	case reHost1Folder.MatchString(line):
		p.MessagesTotal += atoi(reHost1Folder.FindStringSubmatch(line)[1])
	}
}

// imapsyncError: de meest zeggende foutregel uit de log (login mislukt, verbinding, ...).
func imapsyncError(log string) string {
	lines := strings.Split(strings.TrimSpace(log), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		l := lines[i]
		if strings.Contains(l, "Failure") || strings.Contains(l, "Error") || strings.Contains(l, "error") || strings.Contains(l, "failed") {
			return text(l, 300)
		}
	}
	if len(lines) > 0 {
		return text(lines[len(lines)-1], 300)
	}
	return "no output"
}

// CleanupImports ruimt containers en netwerken van imports op die een vorige daemon achterliet (bij de start).
func (s *Service) CleanupImports(ctx context.Context) {
	if s.Engine == nil {
		return
	}
	labels := map[string]string{"panel.managed": "true", "panel.instance": s.cfg.Instance, "panel.role": RoleImport}
	if list, err := s.Engine.ListContainers(ctx, labels); err == nil {
		for _, c := range list {
			if c.Labels["panel.role"] == RoleImport && c.Labels["panel.instance"] == s.cfg.Instance {
				_ = s.Engine.Remove(ctx, c.ID)
			}
		}
	}
	if nets, err := s.Engine.ListNetworks(ctx, labels); err == nil {
		for _, n := range nets {
			if n.Labels["panel.role"] == RoleImport && n.Labels["panel.instance"] == s.cfg.Instance {
				_ = s.Engine.DisconnectNetwork(ctx, n.Name, s.cfg.Dovecot)
				_ = s.Engine.RemoveNetwork(ctx, n.Name)
			}
		}
	}
}

// LookupIPv4 is de standaard-Resolve (systeemresolver, alleen IPv4).
func LookupIPv4(ctx context.Context, host string) ([]netip.Addr, error) {
	return net.DefaultResolver.LookupNetIP(ctx, "ip4", host)
}
