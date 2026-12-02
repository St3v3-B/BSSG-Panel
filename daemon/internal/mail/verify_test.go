package mail

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/backup"
	"panel/daemon/internal/engine"

	"panel/daemon/internal/agecrypt"
)

// verifyEngine: echte Docker voor de testcontainer, met de testlabels erbij (de rest van ImportEngine is niet nodig).
type verifyEngine struct {
	d    *engine.Docker
	inst string
}

func (e *verifyEngine) CreatePoolNetwork(context.Context, string, map[string]string) (netip.Prefix, error) {
	return netip.Prefix{}, errors.New("not in this test")
}
func (e *verifyEngine) RemoveNetwork(context.Context, string) error             { return nil }
func (e *verifyEngine) ConnectNetwork(context.Context, string, string) error    { return nil }
func (e *verifyEngine) DisconnectNetwork(context.Context, string, string) error { return nil }
func (e *verifyEngine) EnsureImage(ctx context.Context, image string) error {
	return e.d.EnsureImage(ctx, image, nil)
}
func (e *verifyEngine) Create(ctx context.Context, c engine.ContainerConfig) (string, error) {
	c.Labels["panel.test"] = "true"
	c.Labels["panel.instance"] = e.inst
	return e.d.Create(ctx, c)
}
func (e *verifyEngine) Start(ctx context.Context, id string) error       { return e.d.Start(ctx, id) }
func (e *verifyEngine) Wait(ctx context.Context, id string) (int, error) { return e.d.Wait(ctx, id) }
func (e *verifyEngine) Remove(ctx context.Context, id string) error      { return e.d.Remove(ctx, id) }
func (e *verifyEngine) Logs(ctx context.Context, id string, follow bool) (io.ReadCloser, error) {
	return e.d.Logs(ctx, id, follow)
}
func (e *verifyEngine) RestrictEgress(context.Context, netip.Prefix, []netip.AddrPort) (func(), error) {
	return func() {}, nil
}
func (e *verifyEngine) ListContainers(ctx context.Context, labels map[string]string) ([]engine.ContainerSummary, error) {
	return e.d.ContainerSummaries(ctx, labels)
}
func (e *verifyEngine) ListNetworks(context.Context, map[string]string) ([]engine.NetworkInfo, error) {
	return nil, nil
}
func (e *verifyEngine) Resolve(context.Context, string) ([]netip.Addr, error) {
	return nil, errors.New("no DNS")
}

// ftpLocation start een FTP-server (Docker, alleen 127.0.0.1, testlabels) als backuplocatie.
func ftpLocation(t *testing.T, inst string) backup.S3 {
	t.Helper()
	var base int
	for try := 0; try < 50 && base == 0; try++ {
		b, _ := rand.Int(rand.Reader, big.NewInt(20000))
		p0, ok := 30000+int(b.Int64()), true
		for p := p0; p < p0+10 && ok; p++ {
			ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(p))
			if err != nil {
				ok = false
				continue
			}
			ln.Close()
		}
		if ok {
			base = p0
		}
	}
	rng := fmt.Sprintf("%d-%d", base, base+9)
	out, err := exec.Command("docker", "run", "-d", "--quiet", "--label", "panel.test=true", "--label", "panel.instance="+inst,
		"-p", "127.0.0.1::21", "-p", "127.0.0.1:"+rng+":"+rng,
		"-e", "USERS=mailtest|geheim-ftp-mail|/home/mailtest", "-e", "ADDRESS=127.0.0.1",
		"-e", "MIN_PORT="+strconv.Itoa(base), "-e", "MAX_PORT="+strconv.Itoa(base+9), "delfer/alpine-ftp-server").CombinedOutput()
	if err != nil {
		t.Skipf("docker run ftp: %v %s", err, out)
	}
	pout, err := exec.Command("docker", "port", strings.TrimSpace(string(out)), "21/tcp").Output()
	if err != nil {
		t.Fatal(err)
	}
	line := strings.Split(strings.TrimSpace(string(pout)), "\n")[0]
	port, _ := strconv.Atoi(line[strings.LastIndex(line, ":")+1:])
	c := backup.S3{Kind: "ftp", Host: "127.0.0.1", Port: port, Username: "mailtest", Password: "geheim-ftp-mail", Path: "b"}
	for i := 0; i < 60; i++ {
		if r := backup.TestLocation(context.Background(), c); r.OK {
			return c
		}
		time.Sleep(time.Second)
	}
	t.Fatal("ftp server did not come up")
	return c
}

// maildirObject maakt een mailbackup-object zoals backupMailbox (tar van de mailbox → zstd → age).
func maildirObject(t *testing.T, recipients []string, files map[string]string, dirs ...string) []byte {
	t.Helper()
	var buf bytes.Buffer
	enc, err := backup.EncryptWriter(&buf, recipients)
	if err != nil {
		t.Fatal(err)
	}
	zw, _ := backup.NewZstdWriter(enc)
	tw := tar.NewWriter(zw)
	for _, d := range dirs {
		_ = tw.WriteHeader(&tar.Header{Typeflag: tar.TypeDir, Name: "./" + d + "/", Mode: 0o700})
	}
	for n, c := range files {
		_ = tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: "./" + n, Mode: 0o600, Size: int64(len(c))})
		_, _ = tw.Write([]byte(c))
	}
	_ = tw.Close()
	_ = zw.Close()
	_ = enc.Close()
	return buf.Bytes()
}

// TestRealDockerMailVerify: hersteltest van mailbackups tegen een echte FTP-locatie en een echte wegwerpcontainer
// zonder netwerk: geldige (versleutelde) Maildir, verkeerde MD5, beschadigd object, geen Maildir.
func TestRealDockerMailVerify(t *testing.T) {
	if os.Getenv("PANEL_SKIP_DOCKER_TESTS") == "1" {
		t.Skip("PANEL_SKIP_DOCKER_TESTS=1")
	}
	d, err := engine.NewDocker()
	if err != nil {
		t.Skip("no Docker:", err)
	}
	ctx := context.Background()
	if _, err := d.Version(ctx); err != nil {
		t.Skip("no Docker:", err)
	}
	if err := d.EnsureImage(ctx, backup.DefaultDBImage, nil); err != nil {
		t.Skip("image:", err)
	}
	inst := fmt.Sprintf("backup-verify-%d", os.Getpid())
	t.Cleanup(func() {
		ids, _ := exec.Command("docker", "ps", "-aq", "--filter", "label=panel.test=true", "--filter", "label=panel.instance="+inst).Output()
		for _, id := range strings.Fields(string(ids)) {
			_ = exec.Command("docker", "rm", "-f", "-v", id).Run()
		}
	})
	loc := ftpLocation(t, inst)
	tool := filepath.Join(t.TempDir(), "panel-daemon")
	build := exec.Command("go", "build", "-o", tool, "panel/daemon/cmd/panel-daemon")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	tmp := t.TempDir()
	s := New(Config{Instance: inst, TmpDir: tmp}, nil, nil)
	s.Engine = &verifyEngine{d: d, inst: inst}
	s.ToolBinary = tool

	priv, pub, _ := agecrypt.Generate()
	msg := "Return-Path: <a@panel.test>\nSubject: test\n\nhallo\n"
	good := maildirObject(t, []string{pub}, map[string]string{"Maildir/cur/1.x:2,S": msg, "Maildir/new/2.x": msg, "Maildir/.Archief/cur/3.x:2,S": msg},
		"Maildir", "Maildir/cur", "Maildir/new", "Maildir/tmp", "Maildir/.Archief", "Maildir/.Archief/cur", "Maildir/.Archief/new")
	key := "mail/panel.test/1/alice_at_panel.test.tar.zst.age"
	sums, err := backup.PutObjectSums(ctx, loc, key, bytes.NewReader(good))
	if err != nil {
		t.Fatal(err)
	}
	req := VerifyRequest{S3: loc, Key: key, SHA256: sums.SHA256, MD5: sums.MD5, Size: sums.Size, Encrypted: true, Identity: priv}

	// 1. Geldig.
	if err := s.StartVerify(1, req); err != nil {
		t.Fatal(err)
	}
	st := waitJob(t, s, JobVerify, 1)
	v := st.Verify
	if st.State != "completed" || v == nil || !v.Successful || v.Messages != 3 || v.Folders != 2 || !v.MD5Checked || !v.Encrypted || v.ObjectBytes != sums.Size {
		t.Fatalf("valid maildir: %+v %+v", st, v)
	}
	// 2. Andere MD5: geweigerd met een duidelijke fout (de container start dan niet eens).
	bad := req
	bad.MD5 = strings.Repeat("0", 32)
	_ = s.StartVerify(2, bad)
	if st = waitJob(t, s, JobVerify, 2); st.State != "failed" || st.Verify == nil || !strings.Contains(st.Verify.Error, "MD5 is "+sums.MD5) {
		t.Fatalf("md5 mismatch: %+v", st)
	}
	// 3. Object op de locatie veranderd: SHA-256 klopt niet.
	changed := append([]byte(nil), good...)
	changed[len(changed)-20] ^= 0xff
	if _, err := backup.PutObject(ctx, loc, key, bytes.NewReader(changed)); err != nil {
		t.Fatal(err)
	}
	_ = s.StartVerify(3, req)
	if st = waitJob(t, s, JobVerify, 3); st.State != "failed" || !strings.Contains(st.Verify.Error, "checksum mismatch") {
		t.Fatalf("changed object: %+v", st)
	}
	// 4. Geen Maildir (onversleuteld, oude backup zonder MD5).
	notMail := maildirObject(t, nil, map[string]string{"readme.txt": "x"})
	key2 := "mail/panel.test/1/bob_at_panel.test.tar.zst"
	s2, _ := backup.PutObjectSums(ctx, loc, key2, bytes.NewReader(notMail))
	_ = s.StartVerify(4, VerifyRequest{S3: loc, Key: key2, SHA256: s2.SHA256, Size: s2.Size})
	if st = waitJob(t, s, JobVerify, 4); st.State != "failed" || !strings.Contains(st.Verify.Error, "no Maildir directory") || st.Verify.MD5Checked {
		t.Fatalf("not a maildir: %+v %+v", st, st.Verify)
	}
	if strings.Contains(fmt.Sprint(st), priv) || strings.Contains(fmt.Sprint(st), "geheim-ftp-mail") {
		t.Fatal("secret in the job status")
	}
	// Opgeruimd: geen testcontainers, geen tijdelijke bestanden.
	left, _ := d.ContainerSummaries(ctx, map[string]string{"panel.instance": inst, "panel.role": RoleImport})
	if len(left) != 0 {
		t.Fatalf("verify containers left: %v", left)
	}
	if ents, _ := os.ReadDir(tmp); len(ents) != 0 {
		t.Fatalf("tmp not empty: %v", ents)
	}
}
