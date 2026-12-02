package backup

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Echte SFTP-, FTP- en SMB-servers in Docker (labels panel.test=true + eigen panel.instance), alleen op 127.0.0.1.

func docker(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func needDocker(t *testing.T) string {
	t.Helper()
	if os.Getenv("PANEL_SKIP_DOCKER_TESTS") == "1" {
		t.Skip("PANEL_SKIP_DOCKER_TESTS=1")
	}
	if err := exec.Command("docker", "info").Run(); err != nil {
		t.Skip("geen Docker:", err)
	}
	instance := fmt.Sprintf("backup-locations-%d", os.Getpid())
	t.Cleanup(func() {
		ids, _ := exec.Command("docker", "ps", "-aq", "--filter", "label=panel.test=true", "--filter", "label=panel.instance="+instance).Output()
		for _, id := range strings.Fields(string(ids)) {
			_ = exec.Command("docker", "rm", "-f", "-v", id).Run()
		}
	})
	return instance
}

func runServer(t *testing.T, instance string, args ...string) string {
	t.Helper()
	base := []string{"run", "-d", "--quiet", "--label", "panel.test=true", "--label", "panel.instance=" + instance}
	return docker(t, append(base, args...)...)
}

func hostPortOf(t *testing.T, id, port string) int {
	t.Helper()
	out := docker(t, "port", id, port)
	line := strings.Split(out, "\n")[0]
	p, err := strconv.Atoi(line[strings.LastIndex(line, ":")+1:])
	if err != nil {
		t.Fatalf("port %q: %v", out, err)
	}
	return p
}

// waitStore probeert tot de server antwoordt (servers hebben even nodig om te starten).
func waitStore(t *testing.T, c S3) store {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for {
		st, err := newStore(c)
		if err == nil {
			return st
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s did not come up: %v", c.Kind, err)
		}
		time.Sleep(time.Second)
	}
}

// roundTrip: put (met submappen), get met juiste lengte en inhoud, overschrijven, remove; geen .part achter.
func roundTrip(t *testing.T, st store) {
	t.Helper()
	ctx := context.Background()
	data := make([]byte, 3<<20+123)
	if _, err := rand.Read(data); err != nil {
		t.Fatal(err)
	}
	key := "backups/0f1e2d3c-uuid/42.tar.zst"
	n, err := st.put(ctx, key, bytes.NewReader(data))
	if err != nil || n != int64(len(data)) {
		t.Fatalf("put: %d %v", n, err)
	}
	if _, err := st.put(ctx, key, bytes.NewReader(data)); err != nil {
		t.Fatalf("overwrite: %v", err)
	}
	rc, size, err := st.get(ctx, key)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	got, err := io.ReadAll(rc)
	rc.Close()
	if err != nil || size != int64(len(data)) || !bytes.Equal(got, data) {
		t.Fatalf("get: size %d, %d bytes, equal=%v, err %v", size, len(got), bytes.Equal(got, data), err)
	}
	if _, _, err := st.get(ctx, key+".part"); err == nil {
		t.Fatal(".part left behind")
	}
	if err := st.remove(ctx, key); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if _, _, err := st.get(ctx, key); err == nil {
		t.Fatal("still there after remove")
	}
	// Afgebroken upload (ctx klaar): geen object en geen .part.
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := st.put(cctx, "backups/cut.tar.zst", bytes.NewReader(data)); err == nil {
		t.Fatal("cancelled put succeeded")
	}
	if _, _, err := st.get(ctx, "backups/cut.tar.zst"); err == nil {
		t.Fatal("cancelled upload left an object")
	}
}

func TestSFTPLocation(t *testing.T) {
	inst := needDocker(t)
	id := runServer(t, inst, "-p", "127.0.0.1::22", "atmoz/sftp:alpine", "backup:geheim-sftp:1001::upload")
	c := S3{Kind: "sftp", Host: "127.0.0.1", Port: hostPortOf(t, id, "22/tcp"), Username: "backup", Password: "geheim-sftp", Path: "upload/panel"}
	// Zonder host-sleutel weigert een backup; de test geeft de sleutel terug.
	if _, err := newStore(c); err != ErrHostKeyRequired {
		t.Fatalf("want ErrHostKeyRequired, got %v", err)
	}
	var res TestResult
	for i := 0; i < 60; i++ {
		if res = TestLocation(context.Background(), c); res.OK {
			break
		}
		time.Sleep(time.Second)
	}
	if !res.OK || !strings.HasPrefix(res.HostKey, "ssh-") || !strings.HasPrefix(res.HostKeyFingerprint, "SHA256:") {
		t.Fatalf("test: %+v", res)
	}
	c.HostKey = res.HostKey
	st := waitStore(t, c)
	defer st.Close()
	roundTrip(t, st)
	// Een andere host-sleutel wordt geweigerd.
	bad := c
	bad.HostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEQl99UNXmNv1cvCvM2T09m0Iz7zkGj06pkC2FurhgbT other"
	if _, err := newStore(bad); err == nil || !strings.Contains(err.Error(), "host key changed") {
		t.Fatalf("want host key mismatch, got %v", err)
	}
	// Fout wachtwoord: een fout zonder het wachtwoord erin.
	wrong := c
	wrong.Password = "verkeerd-wachtwoord"
	if r := TestLocation(context.Background(), wrong); r.OK || strings.Contains(r.Error, "verkeerd-wachtwoord") {
		t.Fatalf("wrong password: %+v", r)
	}
}

func freePortRange(t *testing.T, n int) int {
	t.Helper()
	for try := 0; try < 50; try++ {
		b, _ := rand.Int(rand.Reader, big.NewInt(20000))
		base := 30000 + int(b.Int64())
		ok := true
		for p := base; p < base+n && ok; p++ {
			ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(p))
			if err != nil {
				ok = false
				continue
			}
			ln.Close()
		}
		if ok {
			return base
		}
	}
	t.Fatal("no free port range")
	return 0
}

func TestFTPLocation(t *testing.T) {
	inst := needDocker(t)
	// Passieve poorten 1:1 doorgeven: de server noemt ze zelf in zijn PASV-antwoord.
	base := freePortRange(t, 10)
	rng := fmt.Sprintf("%d-%d", base, base+9)
	id := runServer(t, inst, "-p", "127.0.0.1::21", "-p", "127.0.0.1:"+rng+":"+rng,
		"-e", "USERS=backup|geheim-ftp|/home/backup", "-e", "ADDRESS=127.0.0.1",
		"-e", "MIN_PORT="+strconv.Itoa(base), "-e", "MAX_PORT="+strconv.Itoa(base+9), "delfer/alpine-ftp-server")
	c := S3{Kind: "ftp", Host: "127.0.0.1", Port: hostPortOf(t, id, "21/tcp"), Username: "backup", Password: "geheim-ftp", Path: "panel"}
	st := waitStore(t, c)
	defer st.Close()
	roundTrip(t, st)
	if r := TestLocation(context.Background(), c); !r.OK {
		t.Fatalf("test: %+v", r)
	}
}

func TestSMBLocation(t *testing.T) {
	inst := needDocker(t)
	id := runServer(t, inst, "-p", "127.0.0.1::445", "dperson/samba", "-p",
		"-u", "backup;geheim-smb", "-s", "backups;/share;yes;no;no;backup")
	c := S3{Kind: "smb", Host: "127.0.0.1", Port: hostPortOf(t, id, "445/tcp"), Username: "backup", Password: "geheim-smb", Share: "backups", Path: "panel"}
	st := waitStore(t, c)
	defer st.Close()
	roundTrip(t, st)
	if r := TestLocation(context.Background(), c); !r.OK {
		t.Fatalf("test: %+v", r)
	}
}

func TestLocationValidation(t *testing.T) {
	for _, c := range []struct {
		s  S3
		ok bool
	}{
		{S3{Endpoint: "https://s3.example", Bucket: "b"}, true},
		{S3{Kind: "s3"}, false},
		{S3{Kind: "sftp", Host: "h", Username: "u"}, true},
		{S3{Kind: "ftp", Host: "h"}, false},
		{S3{Kind: "smb", Host: "h", Username: "u"}, false},
		{S3{Kind: "smb", Host: "h", Username: "u", Share: "s"}, true},
		{S3{Kind: "nfs", Host: "h", Username: "u"}, false},
	} {
		if c.s.Valid() != c.ok {
			t.Fatalf("%+v: want %v", c.s.Kind, c.ok)
		}
	}
	if _, err := newStore(S3{Kind: "nfs"}); err == nil {
		t.Fatal("unknown kind accepted")
	}
	if got := Scrub("login failed for geheim123 at host", S3{Password: "geheim123"}); strings.Contains(got, "geheim123") {
		t.Fatal(got)
	}
}
