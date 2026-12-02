package paneldr

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/backup"
)

// Panelbackup vanuit de daemon naar een echte FTP-server (Docker, labels panel.test=true + eigen panel.instance, alleen
// 127.0.0.1), en terug via de herstel-CLI-route (ParseLocation + Fetch met DR_PASSWORD).

func ftpServer(t *testing.T) backup.S3 {
	t.Helper()
	if os.Getenv("PANEL_SKIP_DOCKER_TESTS") == "1" {
		t.Skip("PANEL_SKIP_DOCKER_TESTS=1")
	}
	if err := exec.Command("docker", "info").Run(); err != nil {
		t.Skip("no Docker:", err)
	}
	inst := fmt.Sprintf("panel-dr-%d", os.Getpid())
	t.Cleanup(func() {
		ids, _ := exec.Command("docker", "ps", "-aq", "--filter", "label=panel.test=true", "--filter", "label=panel.instance="+inst).Output()
		for _, id := range strings.Fields(string(ids)) {
			_ = exec.Command("docker", "rm", "-f", "-v", id).Run()
		}
	})
	base := freePorts(t, 10)
	rng := fmt.Sprintf("%d-%d", base, base+9)
	out, err := exec.Command("docker", "run", "-d", "--quiet", "--label", "panel.test=true", "--label", "panel.instance="+inst,
		"-p", "127.0.0.1::21", "-p", "127.0.0.1:"+rng+":"+rng,
		"-e", "USERS=drtest|geheim-ftp-dr|/home/drtest", "-e", "ADDRESS=127.0.0.1",
		"-e", "MIN_PORT="+strconv.Itoa(base), "-e", "MAX_PORT="+strconv.Itoa(base+9), "delfer/alpine-ftp-server").CombinedOutput()
	if err != nil {
		t.Fatalf("docker run: %v %s", err, out)
	}
	id := strings.TrimSpace(string(out))
	pout, err := exec.Command("docker", "port", id, "21/tcp").Output()
	if err != nil {
		t.Fatal(err)
	}
	line := strings.Split(strings.TrimSpace(string(pout)), "\n")[0]
	port, _ := strconv.Atoi(line[strings.LastIndex(line, ":")+1:])
	c := backup.S3{Kind: "ftp", Host: "127.0.0.1", Port: port, Username: "drtest", Password: "geheim-ftp-dr", Path: "panel"}
	for i := 0; i < 60; i++ {
		if r := backup.TestLocation(context.Background(), c); r.OK {
			return c
		}
		time.Sleep(time.Second)
	}
	t.Fatal("ftp server did not come up")
	return c
}

func freePorts(t *testing.T, n int) int {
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
	t.Fatal("no free ports")
	return 0
}

func waitDone(t *testing.T, s *Service, id int) Status {
	t.Helper()
	for i := 0; i < 600; i++ {
		st, err := s.Get(id)
		if err != nil {
			t.Fatal(err)
		}
		if st.State != "running" {
			return st
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("job did not finish")
	return Status{}
}

func TestServiceToLocationAndBack(t *testing.T) {
	loc := ftpServer(t)
	payload := make([]byte, 2<<20)
	rand.Read(payload)
	src := makeTar(t, map[string][]byte{"manifest.json": []byte(`{"format":1}`), "postgres.sql": payload})
	s := &Service{TmpDir: t.TempDir(), Run: func(ctx context.Context, stdout, stderr io.Writer, manifest string, req Request) error {
		fmt.Fprintln(stderr, "==> dumping postgres")
		os.WriteFile(manifest, []byte(`{"format":1,"files":[]}`), 0o600)
		_, err := stdout.Write(src)
		return err
	}}
	if err := s.Start(1, Request{S3: loc, Key: "bad key", Recipient: tsRecipient}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("invalid key accepted: %v", err)
	}
	key := "panel-backups/panel-backup-20261129-0300.tar.zst.age"
	if err := s.Start(1, Request{S3: loc, Key: key, Recipient: tsRecipient}); err != nil {
		t.Fatal(err)
	}
	st := waitDone(t, s, 1)
	if st.State != "completed" || len(st.SHA256) != 64 || len(st.MD5) != 32 || st.Size == 0 || st.Bytes != int64(len(src)) || string(st.Manifest) != `{"format":1,"files":[]}` || !strings.Contains(st.LogTail, "dumping postgres") {
		t.Fatalf("status %+v", st)
	}

	// Terug zoals panel-restore.sh het doet: ftp://-URL, wachtwoord uit de omgeving.
	l, err := ParseLocation(fmt.Sprintf("ftp://drtest@127.0.0.1:%d/panel/%s", loc.Port, key), func(k string) string {
		if k == "DR_PASSWORD" {
			return "geheim-ftp-dr"
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "a.age")
	sc, err := Fetch(context.Background(), l, out)
	if err != nil || sc.SHA256 != st.SHA256 || sc.MD5 != st.MD5 {
		t.Fatalf("fetch: sidecars %+v (want %q, %q) %v", sc, st.SHA256, st.MD5, err)
	}
	got, gotMD5, _ := fileSums(out)
	if got != st.SHA256 || gotMD5 != st.MD5 {
		t.Fatal("downloaded file has a different checksum")
	}
	// De .md5 ernaast heeft het formaat van md5sum (`<md5>  <bestandsnaam>`).
	if rc, _, err := backup.OpenObject(context.Background(), loc, key+".md5"); err != nil {
		t.Fatal(err)
	} else {
		b, _ := io.ReadAll(rc)
		rc.Close()
		if string(b) != st.MD5+"  panel-backup-20261129-0300.tar.zst.age\n" {
			t.Fatalf(".md5: %q", b)
		}
	}
	f, _ := os.Open(out)
	defer f.Close()
	r, err := Unpack(AgeSealer{}, f, tsIdentity)
	if err != nil {
		t.Fatal(err)
	}
	files := readTar(t, r)
	if len(files["postgres.sql"]) != len(payload) {
		t.Fatal("restored contents differ")
	}

	// Mislukt verzamelen: geen object op de locatie, status failed met de laatste regel van het script.
	s.Run = func(ctx context.Context, stdout, stderr io.Writer, manifest string, req Request) error {
		stdout.Write(src[:1000])
		fmt.Fprintln(stderr, "error: pg_dump failed")
		return errors.New("exit status 1")
	}
	key2 := "panel-backups/failed.tar.zst.age"
	if err := s.Start(2, Request{S3: loc, Key: key2, Recipient: tsRecipient}); err != nil {
		t.Fatal(err)
	}
	st = waitDone(t, s, 2)
	if st.State != "failed" || !strings.Contains(st.Error, "pg_dump failed") {
		t.Fatalf("status %+v", st)
	}
	if rc, _, err := backup.OpenObject(context.Background(), loc, key2); err == nil {
		rc.Close()
		t.Fatal("a failed backup left an object behind")
	}

	// Afbreken.
	s.Run = func(ctx context.Context, stdout, stderr io.Writer, manifest string, req Request) error {
		<-ctx.Done()
		return ctx.Err()
	}
	if err := s.Start(3, Request{S3: loc, Key: "panel-backups/c.tar.zst.age", Recipient: tsRecipient}); err != nil {
		t.Fatal(err)
	}
	if err := s.Start(4, Request{S3: loc, Key: "panel-backups/d.tar.zst.age", Recipient: tsRecipient}); !errors.Is(err, ErrRunning) {
		t.Fatalf("second job: %v", err)
	}
	s.Cancel(3)
	if st := waitDone(t, s, 3); st.State != "cancelled" {
		t.Fatalf("cancel: %+v", st)
	}
	if _, err := s.Get(99); !errors.Is(err, ErrNotFound) {
		t.Fatal("unknown job")
	}
}
