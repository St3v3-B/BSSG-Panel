package mail

import (
	"bufio"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/backup"
	"panel/daemon/internal/egress"
	"panel/daemon/internal/engine"
)

// stackEngine is een ImportEngine voor TestRealStackFeatures: echte Docker, maar met de testlabels op alles en de
// bron (een tweede Dovecot) met een vast IP op het importnetwerk. Het egress-filter staat in de test uit.
type stackEngine struct {
	d        *engine.Docker
	inst     string
	source   string // containernaam van de bron
	subnet   netip.Prefix
	sourceIP string
}

func (e *stackEngine) testLabels(l map[string]string) map[string]string {
	out := map[string]string{"panel.test": "true"}
	for k, v := range l {
		out[k] = v
	}
	return out
}

func (e *stackEngine) CreatePoolNetwork(ctx context.Context, name string, labels map[string]string) (netip.Prefix, error) {
	args := []string{"network", "create", "--subnet", e.subnet.String()}
	for k, v := range e.testLabels(labels) {
		args = append(args, "--label", k+"="+v)
	}
	if out, err := exec.CommandContext(ctx, "docker", append(args, name)...).CombinedOutput(); err != nil {
		return netip.Prefix{}, fmt.Errorf("%v: %s", err, out)
	}
	if out, err := exec.CommandContext(ctx, "docker", "network", "connect", "--ip", e.sourceIP, name, e.source).CombinedOutput(); err != nil {
		_ = e.d.RemoveNetwork(ctx, name)
		return netip.Prefix{}, fmt.Errorf("%v: %s", err, out)
	}
	return e.subnet, nil
}
func (e *stackEngine) RemoveNetwork(ctx context.Context, name string) error {
	_ = e.d.DisconnectNetwork(ctx, name, e.source)
	return e.d.RemoveNetwork(ctx, name)
}
func (e *stackEngine) ConnectNetwork(ctx context.Context, n, c string) error {
	return e.d.ConnectNetwork(ctx, n, c)
}
func (e *stackEngine) DisconnectNetwork(ctx context.Context, n, c string) error {
	return e.d.DisconnectNetwork(ctx, n, c)
}
func (e *stackEngine) EnsureImage(ctx context.Context, image string) error {
	return e.d.EnsureImage(ctx, image, nil)
}
func (e *stackEngine) Create(ctx context.Context, c engine.ContainerConfig) (string, error) {
	c.Labels = e.testLabels(c.Labels)
	return e.d.Create(ctx, c)
}
func (e *stackEngine) Start(ctx context.Context, id string) error       { return e.d.Start(ctx, id) }
func (e *stackEngine) Wait(ctx context.Context, id string) (int, error) { return e.d.Wait(ctx, id) }
func (e *stackEngine) Remove(ctx context.Context, id string) error      { return e.d.Remove(ctx, id) }
func (e *stackEngine) Resolve(context.Context, string) ([]netip.Addr, error) {
	return nil, fmt.Errorf("no DNS in the test")
}
func (e *stackEngine) Logs(ctx context.Context, id string, follow bool) (io.ReadCloser, error) {
	return e.d.Logs(ctx, id, follow)
}
func (e *stackEngine) RestrictEgress(context.Context, netip.Prefix, []netip.AddrPort) (func(), error) {
	return func() {}, egress.ErrNotRestricted
}
func (e *stackEngine) ListContainers(ctx context.Context, l map[string]string) ([]engine.ContainerSummary, error) {
	return e.d.ContainerSummaries(ctx, l)
}
func (e *stackEngine) ListNetworks(ctx context.Context, l map[string]string) ([]engine.NetworkInfo, error) {
	return e.d.ListNetworks(ctx, l)
}

// imapSelect logt in via IMAPS en opent mailbox; geeft of SELECT slaagde en het antwoord.
func imapSelect(t *testing.T, addr, user, pw, mailbox string) (bool, string) {
	t.Helper()
	c, err := tls.Dial("tcp", addr, &tls.Config{InsecureSkipVerify: true})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(20 * time.Second))
	r := bufio.NewReader(c)
	if _, err := r.ReadString('\n'); err != nil {
		t.Fatal(err)
	}
	cmd := func(tag, line string) string {
		fmt.Fprintf(c, "%s %s\r\n", tag, line)
		for {
			l, err := r.ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			if strings.HasPrefix(l, tag+" ") {
				return strings.TrimSpace(l)
			}
		}
	}
	if res := cmd("a1", fmt.Sprintf("LOGIN %q %q", user, pw)); !strings.HasPrefix(res, "a1 OK") {
		t.Fatalf("login %s: %s", user, res)
	}
	res := cmd("a2", fmt.Sprintf("SELECT %q", mailbox))
	cmd("a3", "LOGOUT")
	return strings.HasPrefix(res, "a2 OK"), res
}

func waitJob(t *testing.T, s *Service, kind string, id int) JobStatus {
	t.Helper()
	deadline := time.Now().Add(4 * time.Minute)
	for time.Now().Before(deadline) {
		st, ok := s.Job(kind, id)
		if !ok {
			t.Fatalf("%s %d unknown", kind, id)
		}
		if st.State != "running" {
			return st
		}
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatalf("%s %d did not finish", kind, id)
	return JobStatus{}
}

func (s *Service) count(t *testing.T, ctx context.Context, address, folder string) int {
	t.Helper()
	out, err := s.exec(ctx, s.cfg.Dovecot, nil, "doveadm", "-f", "tab", "mailbox", "status", "-u", address, "messages", folder)
	if err != nil {
		t.Fatalf("mailbox status %s %s: %v", address, folder, err)
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	f := strings.Split(strings.TrimSpace(lines[len(lines)-1]), "\t")
	n, _ := strconv.Atoi(strings.TrimSpace(f[len(f)-1]))
	return n
}

// TestRealStackFeatures draait alleen vanuit deploy/test/mail-stack.sh (MAIL_STACK_FEATURES gezet): lijsten-map,
// ACL van een gedeelde mailbox, mappenlijst, backup + herstel (map en hele mailbox) naar een SFTP-testcontainer en
// een import met imapsync uit een tweede Dovecot (ook opnieuw: incrementeel).
func TestRealStackFeatures(t *testing.T) {
	inst := os.Getenv("MAIL_STACK_INSTANCE")
	if inst == "" || os.Getenv("MAIL_STACK_FEATURES") == "" {
		t.Skip("only from deploy/test/mail-stack.sh")
	}
	d, err := engine.NewDocker()
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{Hostname: "mail.panel.test", Instance: inst, EnvFile: "/nonexistent", Postfix: inst + "-postfix", Dovecot: inst + "-dovecot", Rspamd: inst + "-rspamd", Unbound: inst + "-unbound", TmpDir: t.TempDir(), ImportAllowPrivate: true}
	s := New(cfg, NewDockerAdapter(d), nil)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancel()

	// Lijsten (Rspamd-map) en ACL van de gedeelde mailbox.
	if err := s.PutLists(ctx, []MailList{{Address: "team@panel.test", Members: []string{"alice@panel.test", "carol@panel.test"}}}); err != nil {
		t.Fatal(err)
	}
	if err := s.PutACL(ctx, "shared@panel.test", []ACLMember{{Address: "alice@panel.test", Rights: "write"}}); err != nil {
		t.Fatal(err)
	}
	// doveadm negeert ACL's: controleer via IMAP (master-login zoals de webmail) dat alice de gedeelde mailbox kan
	// openen en bob niet.
	imapAddr, master := "127.0.0.1:"+os.Getenv("MAIL_STACK_IMAP_PORT"), os.Getenv("MAIL_STACK_MASTER_PW")
	if ok, msg := imapSelect(t, imapAddr, "alice@panel.test*panel-webmail", master, "Shared/shared@panel.test"); !ok {
		t.Fatalf("alice cannot open the shared mailbox: %s", msg)
	}
	if ok, _ := imapSelect(t, imapAddr, "bob@panel.test*panel-webmail", master, "Shared/shared@panel.test"); ok {
		t.Fatal("bob can open the shared mailbox")
	}
	t.Log("lists map written, ACL set, shared mailbox visible for alice only")

	// Backup + herstel via SFTP.
	port, _ := strconv.Atoi(os.Getenv("MAIL_STACK_SFTP_PORT"))
	loc := backup.S3{Kind: "sftp", Host: "127.0.0.1", Port: port, Username: "backup", Password: os.Getenv("MAIL_STACK_SFTP_PW"), Path: "upload"}
	tr := backup.TestLocation(ctx, loc)
	if !tr.OK {
		t.Fatalf("sftp test location: %+v", tr)
	}
	loc.HostKey = tr.HostKey
	before := s.count(t, ctx, "alice@panel.test", "INBOX")
	if before < 2 {
		t.Fatalf("alice has only %d messages", before)
	}
	if err := s.StartBackup(1, BackupRequest{S3: loc, Items: []BackupItemRequest{{Address: "alice@panel.test", Key: "mail/panel.test/1/alice_at_panel.test.tar.zst"}, {Address: "nobody@panel.test", Key: "mail/panel.test/1/nobody_at_panel.test.tar.zst"}}}); err != nil {
		t.Fatal(err)
	}
	st := waitJob(t, s, JobBackup, 1)
	if st.State != "completed" || st.Items[0].Status != "completed" || len(st.Items[0].SHA256) != 64 || st.Items[0].Size == 0 || st.Items[1].Status != "completed" {
		t.Fatalf("backup: %+v", st)
	}
	// .part is weg na het hernoemen.
	if rc, _, err := backup.OpenObject(ctx, loc, "mail/panel.test/1/alice_at_panel.test.tar.zst.part"); err == nil {
		rc.Close()
		t.Fatal(".part left behind")
	}
	t.Logf("backup alice: %d bytes, sha256 %s, md5 %s", st.Items[0].Size, st.Items[0].SHA256[:12], st.Items[0].MD5)
	// Hersteltest van die echte Dovecot-Maildir (wegwerpcontainer zonder netwerk).
	tool := filepath.Join(t.TempDir(), "panel-daemon")
	build := exec.Command("go", "build", "-o", tool, "panel/daemon/cmd/panel-daemon")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	s.Engine, s.ToolBinary = &verifyEngine{d: d, inst: inst}, tool
	if err := s.StartVerify(1, VerifyRequest{S3: loc, Key: "mail/panel.test/1/alice_at_panel.test.tar.zst", SHA256: st.Items[0].SHA256, MD5: st.Items[0].MD5, Size: st.Items[0].Size}); err != nil {
		t.Fatal(err)
	}
	if v := waitJob(t, s, JobVerify, 1); v.State != "completed" || v.Verify == nil || v.Verify.Messages < before || !v.Verify.MD5Checked {
		t.Fatalf("restore test of alice: %+v %+v", v, v.Verify)
	}
	// Verkeerde checksum: herstel weigert, er verandert niets.
	if _, err := s.exec(ctx, cfg.Dovecot, nil, "doveadm", "expunge", "-u", "alice@panel.test", "mailbox", "INBOX", "all"); err != nil {
		t.Fatal(err)
	}
	if n := s.count(t, ctx, "alice@panel.test", "INBOX"); n != 0 {
		t.Fatalf("expunge left %d", n)
	}
	bad := RestoreRequest{S3: loc, Address: "alice@panel.test", Key: "mail/panel.test/1/alice_at_panel.test.tar.zst", SHA256: strings.Repeat("0", 64), Size: st.Items[0].Size}
	if err := s.StartRestore(1, bad); err != nil {
		t.Fatal(err)
	}
	if r := waitJob(t, s, JobRestore, 1); r.State != "failed" || !strings.Contains(r.Error, "checksum") {
		t.Fatalf("restore with a wrong checksum: %+v", r)
	}
	if n := s.count(t, ctx, "alice@panel.test", "INBOX"); n != 0 {
		t.Fatalf("failed restore changed the mailbox: %d", n)
	}
	// Eén map (INBOX).
	inbox := "INBOX"
	good := RestoreRequest{S3: loc, Address: "alice@panel.test", Key: bad.Key, SHA256: st.Items[0].SHA256, Size: st.Items[0].Size, Folder: &inbox}
	if err := s.StartRestore(2, good); err != nil {
		t.Fatal(err)
	}
	if r := waitJob(t, s, JobRestore, 2); r.State != "completed" {
		t.Fatalf("restore INBOX: %+v", r)
	}
	if n := s.count(t, ctx, "alice@panel.test", "INBOX"); n != before {
		t.Fatalf("restored INBOX has %d messages, want %d", n, before)
	}
	// Map die niet in de backup staat.
	missing := "Bestaat/Niet"
	good.Folder = &missing
	if err := s.StartRestore(3, good); err != nil {
		t.Fatal(err)
	}
	if r := waitJob(t, s, JobRestore, 3); r.State != "failed" {
		t.Fatalf("restore of a missing folder: %+v", r)
	}
	// Hele mailbox.
	good.Folder = nil
	if _, err := s.exec(ctx, cfg.Dovecot, nil, "doveadm", "expunge", "-u", "alice@panel.test", "mailbox", "INBOX", "all"); err != nil {
		t.Fatal(err)
	}
	if err := s.StartRestore(4, good); err != nil {
		t.Fatal(err)
	}
	if r := waitJob(t, s, JobRestore, 4); r.State != "completed" {
		t.Fatalf("restore mailbox: %+v", r)
	}
	if n := s.count(t, ctx, "alice@panel.test", "INBOX"); n != before {
		t.Fatalf("restored mailbox has %d messages, want %d", n, before)
	}
	if out, _ := s.exec(ctx, cfg.Dovecot, nil, "stat", "-c", "%u:%g", "/var/vmail/panel.test/alice/Maildir/cur"); strings.TrimSpace(out) != "5000:5000" {
		t.Fatalf("owner after restore: %q", out)
	}
	if out, _ := s.exec(ctx, cfg.Dovecot, nil, "ls", "-A", "/var/vmail/.panel-restore"); strings.TrimSpace(out) != "" {
		t.Fatalf("staging left: %q", out)
	}
	t.Logf("restore: wrong checksum refused, INBOX and whole mailbox back (%d messages)", before)

	// Import uit een tweede Dovecot.
	src := os.Getenv("MAIL_STACK_IMPORT_SOURCE")
	sub := netip.MustParsePrefix(os.Getenv("MAIL_STACK_IMPORT_SUBNET"))
	s.Engine = &stackEngine{d: d, inst: inst, source: src, subnet: sub, sourceIP: os.Getenv("MAIL_STACK_IMPORT_IP")}
	req := ImportRequest{Address: "carol@panel.test", Host: os.Getenv("MAIL_STACK_IMPORT_IP"), Port: 993, Security: "ssl", Username: "olduser", Password: os.Getenv("MAIL_STACK_IMPORT_PW"), DestPassword: os.Getenv("MAIL_STACK_IMPORT_TOKEN")}
	if err := s.StartImport(1, req); err != nil {
		t.Fatal(err)
	}
	im := waitJob(t, s, JobImport, 1)
	if im.State != "completed" || im.Progress == nil || im.Progress.MessagesTransferred != 3 {
		t.Fatalf("import: %+v\n%s", im, im.Log)
	}
	if strings.Contains(im.Log, req.Password) || strings.Contains(im.Log, req.DestPassword) {
		t.Fatal("password in the import log")
	}
	if n := s.count(t, ctx, "carol@panel.test", "Archief"); n != 1 {
		t.Fatalf("carol Archief: %d\n%s", n, im.Log)
	}
	inboxCarol := s.count(t, ctx, "carol@panel.test", "INBOX")
	// Opnieuw: niets dubbel.
	if err := s.StartImport(1, req); err != nil {
		t.Fatal(err)
	}
	im = waitJob(t, s, JobImport, 1)
	if im.State != "completed" || im.Progress.MessagesTransferred != 0 || im.Progress.MessagesSkipped != 3 {
		t.Fatalf("second import: %+v\n%s", im.Progress, im.Log)
	}
	if n := s.count(t, ctx, "carol@panel.test", "INBOX"); n != inboxCarol {
		t.Fatalf("second import duplicated: %d vs %d", n, inboxCarol)
	}
	// Opgeruimd: geen importcontainers of -netwerken meer.
	left, _ := d.ContainerSummaries(ctx, map[string]string{"panel.instance": inst, "panel.role": RoleImport})
	nets, _ := d.ListNetworks(ctx, map[string]string{"panel.instance": inst, "panel.role": RoleImport})
	if len(left) != 0 || len(nets) != 0 {
		t.Fatalf("import leftovers: %v %v", left, nets)
	}
	// Verkeerd wachtwoord: mislukt met een leesbare fout.
	req.Password = "wrong-password"
	if err := s.StartImport(2, req); err != nil {
		t.Fatal(err)
	}
	bad2 := waitJob(t, s, JobImport, 2)
	if bad2.State != "failed" || bad2.Error == "" {
		t.Fatalf("wrong password: %+v", bad2)
	}
	t.Logf("import: 3 messages (INBOX + Archief), second run skipped 3, wrong password fails: %s", bad2.Error)
}
