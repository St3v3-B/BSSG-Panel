package daemon

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/moby/moby/api/pkg/stdcopy"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"

	"panel/daemon/internal/agecrypt"
	"panel/daemon/internal/backup"
	"panel/daemon/internal/config"
	"panel/daemon/internal/engine"
)

// minioImage: MinIO met object lock (de officiële images staan niet meer op Docker Hub; pgsty/minio is dezelfde
// community-build). PANEL_TEST_MINIO_IMAGE kiest een andere.
func minioImage() string {
	if v := os.Getenv("PANEL_TEST_MINIO_IMAGE"); v != "" {
		return v
	}
	return "pgsty/minio:latest"
}

// exactCalls: alleen aanroepen op precies dit pad (Calls is een prefix-filter).
func exactCalls(h *harness, path string) []map[string]any {
	var out []map[string]any
	for _, c := range h.panel.Calls(path) {
		if c.Path == path {
			out = append(out, c.Body)
		}
	}
	return out
}

// buildTool bouwt panel-daemon statisch (voor de testcontainer van de hersteltest; de testbinary kan dat niet).
func buildTool(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "panel-daemon")
	cmd := exec.Command("go", "build", "-o", bin, "panel/daemon/cmd/panel-daemon")
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	return bin
}

// TestRealDockerEncryptedBackupObjectLockVerify: MinIO met object lock, een eigen MariaDB en de daemon. Versleutelde
// backup met retentie → object is age, vergrendeld en met de herstelsleutel te ontsleutelen → hersteltest (met de
// dump in een tijdelijke MariaDB) → herstel met de juiste en een verkeerde sleutel → oude onversleutelde backup →
// ontsleutelde download → gewijzigd object faalt bij de hersteltest.
func TestRealDockerEncryptedBackupObjectLockVerify(t *testing.T) {
	if os.Getenv("PANEL_SKIP_DOCKER_TESTS") == "1" {
		t.Skip("PANEL_SKIP_DOCKER_TESTS=1")
	}
	eng, err := engine.NewDocker()
	if err != nil {
		t.Skip("geen Docker:", err)
	}
	ctx := context.Background()
	if _, err := eng.Version(ctx); err != nil {
		t.Skip("geen Docker:", err)
	}
	cli, err := client.New(client.FromEnv)
	if err != nil {
		t.Fatal(err)
	}
	instance := fmt.Sprintf("backup-enc-%d-%d", os.Getpid(), time.Now().UnixNano()%1e6)
	labels := map[string]string{"panel.test": "true", "panel.instance": instance}
	t.Cleanup(func() {
		f := client.Filters{}.Add("label", "panel.test=true").Add("label", "panel.instance="+instance)
		list, _ := cli.ContainerList(context.Background(), client.ContainerListOptions{All: true, Filters: f})
		for _, c := range list.Items {
			_, _ = cli.ContainerRemove(context.Background(), c.ID, client.ContainerRemoveOptions{Force: true, RemoveVolumes: true})
		}
		nets, _ := cli.NetworkList(context.Background(), client.NetworkListOptions{Filters: f})
		for _, n := range nets.Items {
			_, _ = cli.NetworkRemove(context.Background(), n.ID, client.NetworkRemoveOptions{})
		}
	})
	for _, img := range []string{minioImage(), "mariadb:11", "alpine:3.20"} {
		if err := eng.EnsureImage(ctx, img, nil); err != nil {
			t.Skip("image niet beschikbaar:", img, err)
		}
	}
	tool := buildTool(t)

	// MinIO.
	s3Port := freePort(t)
	if _, err := cli.ContainerCreate(ctx, client.ContainerCreateOptions{Config: &container.Config{
		Image: minioImage(), Cmd: []string{"server", "/data", "--address", ":9000"},
		Env:    []string{"MINIO_ROOT_USER=AKTEST", "MINIO_ROOT_PASSWORD=SKTEST-secret-1"},
		Labels: labels, ExposedPorts: network.PortSet{network.MustParsePort("9000/tcp"): {}},
	}, HostConfig: &container.HostConfig{PortBindings: network.PortMap{network.MustParsePort("9000/tcp"): {{HostIP: netip.MustParseAddr("127.0.0.1"), HostPort: fmt.Sprint(s3Port)}}}}, Name: "minio-" + instance}); err != nil {
		t.Fatal(err)
	}
	if _, err := cli.ContainerStart(ctx, "minio-"+instance, client.ContainerStartOptions{}); err != nil {
		t.Fatal(err)
	}
	s3Addr := fmt.Sprintf("127.0.0.1:%d", s3Port)
	mc, err := minio.New(s3Addr, &minio.Options{Creds: credentials.NewStaticV4("AKTEST", "SKTEST-secret-1", ""), BucketLookup: minio.BucketLookupPath})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "MinIO bereikbaar", 60*time.Second, func() bool {
		return mc.MakeBucket(ctx, "locked", minio.MakeBucketOptions{ObjectLocking: true}) == nil
	})
	if err := mc.MakeBucket(ctx, "plain", minio.MakeBucketOptions{}); err != nil {
		t.Fatal(err)
	}
	until := time.Now().Add(24 * time.Hour).UTC().Truncate(time.Second)
	loc := func(bucket string, lock bool) map[string]any {
		m := map[string]any{"endpoint": "http://" + s3Addr, "bucket": bucket, "region": "us-east-1", "access_key": "AKTEST", "secret_key": "SKTEST-secret-1", "path_style": true}
		if lock {
			m["object_lock"] = map[string]any{"mode": "GOVERNANCE", "retain_until": until.Format(time.RFC3339)}
		}
		return m
	}

	var lt backup.TestResult

	// MariaDB (eigen naam).
	dbName := "panel-mariadb-" + instance
	if _, err := cli.ContainerCreate(ctx, client.ContainerCreateOptions{Config: &container.Config{Image: "mariadb:11", Env: []string{"MARIADB_ROOT_PASSWORD=rootpw", "MARIADB_DATABASE=site", "MARIADB_USER=siteu", "MARIADB_PASSWORD=sitepw"}, Labels: labels}, HostConfig: &container.HostConfig{}, Name: dbName}); err != nil {
		t.Fatal(err)
	}
	if _, err := cli.ContainerStart(ctx, dbName, client.ContainerStartOptions{}); err != nil {
		t.Fatal(err)
	}
	sql := func(q string) (string, int) {
		ex, _ := cli.ExecCreate(ctx, dbName, client.ExecCreateOptions{Cmd: []string{"mariadb", "-h127.0.0.1", "-uroot", "-prootpw", "-N", "-B", "site", "-e", q}, AttachStdout: true, AttachStderr: true})
		att, err := cli.ExecAttach(ctx, ex.ID, client.ExecAttachOptions{})
		if err != nil {
			t.Fatal(err)
		}
		var ob, eb bytes.Buffer
		_, _ = stdcopy.StdCopy(&ob, &eb, att.Reader)
		b := append(ob.Bytes(), eb.Bytes()...)
		att.Close()
		for i := 0; i < 100; i++ {
			if r, err := cli.ExecInspect(ctx, ex.ID, client.ExecInspectOptions{}); err == nil && !r.Running {
				return string(bytes.TrimSpace(b)), r.ExitCode
			}
			time.Sleep(50 * time.Millisecond)
		}
		return string(b), -1
	}
	waitFor(t, "MariaDB klaar", 90*time.Second, func() bool {
		out, code := sql("select 1")
		return code == 0 && strings.Contains(out, "1")
	})
	if out, code := sql("create table notes (id int primary key, txt varchar(50)); insert into notes values (1,'one'),(2,'two')"); code != 0 {
		t.Fatal(out)
	}

	h := newHarnessWith(t, eng, nil, nil, "", map[string]string{"panel.test": "true"}, instance, func(c *config.Config, d *Deps) {
		c.MariaDBContainer = dbName
		d.BackupTool = tool
	})
	// Locatietest: object lock aan op "locked", uit op "plain".
	h.expect("POST", "/api/backup-locations/test", map[string]any{"s3": loc("locked", true)}, 200).json(t, &lt)
	if !lt.OK || !lt.ObjectLock {
		t.Fatalf("test van de vergrendelde bucket: %+v", lt)
	}
	h.expect("POST", "/api/backup-locations/test", map[string]any{"s3": loc("plain", true)}, 200).json(t, &lt)
	if lt.OK || !strings.Contains(lt.Error, "object lock is not enabled") {
		t.Fatalf("test zonder object lock moet falen: %+v", lt)
	}

	site := randUUID()
	h.expect("POST", "/api/servers", map[string]any{
		"uuid": site, "type": "web", "image": "alpine:3.20", "http_port": 8080,
		"startup": "sleep 600", "stop": map[string]string{"type": "signal", "value": "SIGKILL"},
		"ready_pattern": "^ready$", "environment": map[string]string{},
		"limits":      map[string]any{"cpu_pct": 50, "memory_mb": 64, "swap_mb": 0, "disk_mb": 0},
		"allocations": []any{}, "skip_install": true,
		"install": map[string]string{"image": "alpine:3.20", "script": "true"},
	}, 202)
	vol := filepath.Join(h.cfg.DataDir, "volumes", site)
	write := func(rel, content string) {
		p := filepath.Join(vol, rel)
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		_ = os.Chown(p, 1000, 1000)
	}
	write("index.php", "<?php echo 'geheime inhoud';")
	write("wp/config.php", "secret=1")
	original := dirTree(t, vol)

	panelPriv, panelPub, _ := agecrypt.Generate()
	recPriv, recPub, _ := agecrypt.Generate()
	dbCreds := []map[string]any{{"name": "site", "host": dbName, "port": 3306, "username": "siteu", "password": "sitepw"}}

	backupReport := func(id int) map[string]any {
		t.Helper()
		var rep map[string]any
		waitFor(t, fmt.Sprintf("backup-rapport %d", id), 120*time.Second, func() bool {
			c := exactCalls(h, fmt.Sprintf("/api/remote/backups/%d", id))
			if len(c) == 0 {
				return false
			}
			rep = c[len(c)-1]
			return true
		})
		return rep
	}
	report := func(path string, n int) map[string]any {
		t.Helper()
		var rep map[string]any
		waitFor(t, path, 180*time.Second, func() bool {
			c := exactCalls(h, path)
			if len(c) < n {
				return false
			}
			rep = c[n-1]
			return true
		})
		return rep
	}

	// 1. Versleutelde backup met retentie.
	key := "servers/" + site + "/1.tar.zst.age"
	h.expect("POST", "/api/servers/"+site+"/backups", map[string]any{
		"backup_id": 1, "s3": loc("locked", true), "key": key, "databases": dbCreds, "recipients": []string{panelPub, recPub},
	}, 202)
	rep := backupReport(1)
	if rep["successful"] != true {
		t.Fatalf("backup mislukt: %v", rep)
	}
	sha := rep["sha256"].(string)
	obj, err := mc.GetObject(ctx, "locked", key, minio.GetObjectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ct, err := io.ReadAll(obj)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(ct)
	if hex.EncodeToString(sum[:]) != sha || !bytes.HasPrefix(ct, []byte(agecrypt.Magic)) {
		t.Fatalf("object: sha %s vs %x, begin %q", sha, sum, ct[:min(30, len(ct))])
	}
	// MD5 over dezelfde (versleutelde) bytes, in hetzelfde rapport.
	md5sum := md5.Sum(ct)
	md5hex, _ := rep["md5"].(string)
	if md5hex != hex.EncodeToString(md5sum[:]) {
		t.Fatalf("md5 %q vs %x", md5hex, md5sum)
	}
	// Vergrendelde bucket: geen kopie met metadata (de eerste versie blijft vergrendeld staan), dus één versie.
	if st, _ := mc.StatObject(ctx, "locked", key, minio.StatObjectOptions{}); st.UserMetadata["Md5"] != "" {
		t.Fatalf("metadata on a locked object: %v", st.UserMetadata)
	}
	if bytes.Contains(ct, []byte("geheime inhoud")) || bytes.Contains(ct, []byte("'one'")) {
		t.Fatal("klare tekst in het object")
	}
	mode, ret, err := mc.GetObjectRetention(ctx, "locked", key, "")
	if err != nil || mode == nil || *mode != minio.Governance || ret == nil || !ret.Equal(until) {
		t.Fatalf("retentie: %v %v %v", mode, ret, err)
	}
	st, _ := mc.StatObject(ctx, "locked", key, minio.StatObjectOptions{})
	if err := mc.RemoveObject(ctx, "locked", key, minio.RemoveObjectOptions{VersionID: st.VersionID}); err == nil {
		t.Fatal("vergrendelde versie kon weg")
	}

	// 2. De herstelsleutel ontsleutelt zonder panel (backup-tool decrypt, zoals age -d).
	keyFile := filepath.Join(t.TempDir(), "recovery.txt")
	_ = os.WriteFile(keyFile, []byte("# recovery key\n"+recPriv+"\n"), 0o600)
	var plain, stderr bytes.Buffer
	if code := backup.ToolMain([]string{"decrypt", "-i", keyFile}, bytes.NewReader(ct), &plain, &stderr); code != 0 {
		t.Fatalf("decrypt: %s", stderr.String())
	}
	names := tarNames(t, plain.Bytes())
	if !names["index.php"] || !names["_databases/site.sql"] {
		t.Fatalf("archief: %v", names)
	}

	// 3. Hersteltest met de dump in een tijdelijke MariaDB.
	h.expect("POST", "/api/servers/"+site+"/backups/1/verify", map[string]any{
		"s3": loc("locked", false), "key": key, "sha256": sha, "md5": md5hex, "size_bytes": len(ct), "encrypted": true, "identity": panelPriv, "load_databases": true,
	}, 202)
	// Eén tegelijk per node.
	if r := h.do("POST", "/api/servers/"+site+"/backups/1/verify", map[string]any{"s3": loc("locked", false), "key": key, "sha256": sha, "encrypted": true, "identity": panelPriv}); r.Code != 409 {
		t.Fatalf("tweede hersteltest: %d", r.Code)
	}
	v := report("/api/remote/backups/1/verify", 1)
	if v["successful"] != true || v["encrypted"] != true || v["md5_checked"] != true || v["files"].(float64) < 2 || v["object_bytes"].(float64) != float64(len(ct)) {
		t.Fatalf("hersteltest: %v", v)
	}
	dbs := v["databases"].([]any)
	if len(dbs) != 1 || dbs[0].(map[string]any)["loaded"] != true || dbs[0].(map[string]any)["tables"].(float64) != 1 {
		t.Fatalf("database in de hersteltest: %v", dbs)
	}
	// Opgeruimd: geen testcontainer, geen tijdelijke map.
	waitFor(t, "testcontainer weg", 30*time.Second, func() bool {
		f := client.Filters{}.Add("label", "panel.instance="+instance).Add("name", "panel-"+site+"-verify-")
		l, _ := cli.ContainerList(ctx, client.ContainerListOptions{All: true, Filters: f})
		return len(l.Items) == 0
	})
	if ents, _ := os.ReadDir(filepath.Join(h.cfg.DataDir, "tmp")); len(ents) != 0 {
		t.Fatalf("tmp niet leeg: %v", ents)
	}

	// 4. Herstel: verkeerde sleutel faalt zonder iets te veranderen, de juiste zet alles terug.
	write("index.php", "CHANGED")
	if out, code := sql("delete from notes"); code != 0 {
		t.Fatal(out)
	}
	changed := dirTree(t, vol)
	otherPriv, _, _ := agecrypt.Generate()
	h.expect("POST", "/api/servers/"+site+"/backups/1/restore", map[string]any{"s3": loc("locked", false), "key": key, "sha256": sha, "databases": dbCreds, "encrypted": true, "identity": otherPriv}, 202)
	r := report("/api/remote/backups/1/restore", 1)
	if r["successful"] != false || strings.Contains(fmt.Sprint(r["error"]), "AGE-SECRET") {
		t.Fatalf("verkeerde sleutel: %v", r)
	}
	if fmt.Sprint(dirTree(t, vol)) != fmt.Sprint(changed) {
		t.Fatal("data veranderd na mislukt herstel")
	}
	h.expect("POST", "/api/servers/"+site+"/backups/1/restore", map[string]any{"s3": loc("locked", false), "key": key, "sha256": sha, "databases": dbCreds, "encrypted": true}, 202)
	if r = report("/api/remote/backups/1/restore", 2); r["successful"] != false || !strings.Contains(fmt.Sprint(r["error"]), "no decryption key") {
		t.Fatalf("zonder sleutel: %v", r)
	}
	// Juiste sleutel en SHA-256 maar een andere MD5: geweigerd vóór er iets verandert.
	h.expect("POST", "/api/servers/"+site+"/backups/1/restore", map[string]any{"s3": loc("locked", false), "key": key, "sha256": sha, "md5": strings.Repeat("0", 32), "databases": dbCreds, "encrypted": true, "identity": recPriv}, 202)
	if r = report("/api/remote/backups/1/restore", 3); r["successful"] != false || !strings.Contains(fmt.Sprint(r["error"]), "MD5 is "+md5hex) {
		t.Fatalf("andere md5: %v", r)
	}
	if fmt.Sprint(dirTree(t, vol)) != fmt.Sprint(changed) {
		t.Fatal("data veranderd na een md5-fout")
	}
	h.expect("POST", "/api/servers/"+site+"/backups/1/restore", map[string]any{"s3": loc("locked", false), "key": key, "sha256": sha, "md5": md5hex, "databases": dbCreds, "encrypted": true, "identity": recPriv}, 202)
	if r = report("/api/remote/backups/1/restore", 4); r["successful"] != true {
		t.Fatalf("herstel met de herstelsleutel: %v", r)
	}
	if fmt.Sprint(dirTree(t, vol)) != fmt.Sprint(original) {
		t.Fatal("herstelde data wijkt af")
	}
	if out, _ := sql("select group_concat(txt order by id) from notes"); out != "one,two" {
		t.Fatalf("database niet hersteld: %q", out)
	}

	// 5. Oude, onversleutelde backup (zonder recipients) herstelt zonder sleutel; met encrypted=true geweigerd.
	key2 := "servers/" + site + "/2.tar.zst"
	h.expect("POST", "/api/servers/"+site+"/backups", map[string]any{"backup_id": 2, "s3": loc("plain", false), "key": key2, "databases": []any{}}, 202)
	rep2 := backupReport(2)
	if rep2["successful"] != true {
		t.Fatal(rep2)
	}
	sha2 := rep2["sha256"].(string)
	// Niet vergrendeld: de MD5 staat als user-metadata x-amz-meta-md5 bij het object.
	st2, err := mc.StatObject(ctx, "plain", key2, minio.StatObjectOptions{})
	if err != nil || st2.UserMetadata["Md5"] != rep2["md5"] || len(st2.UserMetadata["Md5"]) != 32 || st2.Size != int64(rep2["size_bytes"].(float64)) {
		t.Fatalf("x-amz-meta-md5: %v %v (rapport %v)", st2.UserMetadata, err, rep2["md5"])
	}
	h.expect("POST", "/api/servers/"+site+"/backups/2/restore", map[string]any{"s3": loc("plain", false), "key": key2, "sha256": sha2, "databases": []any{}, "encrypted": true, "identity": panelPriv}, 202)
	if r = report("/api/remote/backups/2/restore", 1); r["successful"] != false || !strings.Contains(fmt.Sprint(r["error"]), "should be encrypted") {
		t.Fatalf("downgrade: %v", r)
	}
	h.expect("POST", "/api/servers/"+site+"/backups/2/restore", map[string]any{"s3": loc("plain", false), "key": key2, "sha256": sha2, "databases": []any{}}, 202)
	if r = report("/api/remote/backups/2/restore", 2); r["successful"] != true {
		t.Fatalf("onversleuteld herstel: %v", r)
	}

	// 6. Ontsleutelde download (voor de gebruiker) en de versleutelde variant.
	dl := h.expect("POST", "/api/backup-locations/download", map[string]any{"s3": loc("locked", false), "key": key, "encrypted": true, "identity": panelPriv}, 200)
	if n := tarNames(t, dl.Body); !n["index.php"] {
		t.Fatalf("ontsleutelde download: %v", n)
	}
	raw := h.expect("POST", "/api/backup-locations/download", map[string]any{"s3": loc("locked", false), "key": key}, 200)
	if !bytes.Equal(raw.Body, ct) {
		t.Fatal("versleutelde download wijkt af")
	}
	if r := h.do("POST", "/api/backup-locations/download", map[string]any{"s3": loc("plain", false), "key": key2, "encrypted": true, "identity": panelPriv}); r.Code != 422 {
		t.Fatalf("download van een onversleuteld object met encrypted: %d", r.Code)
	}
	// Download met controle van SHA-256 en MD5: klopt → volledig; andere MD5 → verbinding afgebroken (geen nette EOF).
	rawDL := func(body map[string]any) ([]byte, error) {
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest("POST", h.base+"/api/backup-locations/download", bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+nodeToken)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		return io.ReadAll(res.Body)
	}
	if b, err := rawDL(map[string]any{"s3": loc("locked", false), "key": key, "encrypted": true, "identity": panelPriv, "sha256": sha, "md5": md5hex}); err != nil || !tarNames(t, b)["index.php"] {
		t.Fatalf("gecontroleerde download: %v", err)
	}
	if _, err := rawDL(map[string]any{"s3": loc("locked", false), "key": key, "encrypted": true, "identity": panelPriv, "sha256": sha, "md5": strings.Repeat("1", 32)}); err == nil {
		t.Fatal("download met een andere md5 eindigde netjes")
	}
	if _, err := rawDL(map[string]any{"s3": loc("plain", false), "key": key2, "sha256": strings.Repeat("1", 64)}); err == nil {
		t.Fatal("download met een andere sha256 eindigde netjes")
	}

	// 7. Hersteltest van een gewijzigd object: checksum klopt niet.
	key3 := "servers/" + site + "/3.tar.zst.age"
	h.expect("POST", "/api/servers/"+site+"/backups", map[string]any{"backup_id": 3, "s3": loc("plain", false), "key": key3, "databases": []any{}, "recipients": []string{panelPub}}, 202)
	rep3 := backupReport(3)
	if rep3["successful"] != true {
		t.Fatal(rep3)
	}
	o3, _ := mc.GetObject(ctx, "plain", key3, minio.GetObjectOptions{})
	b3, _ := io.ReadAll(o3)
	b3[len(b3)-30] ^= 0xff
	if _, err := mc.PutObject(ctx, "plain", key3, bytes.NewReader(b3), int64(len(b3)), minio.PutObjectOptions{}); err != nil {
		t.Fatal(err)
	}
	h.expect("POST", "/api/servers/"+site+"/backups/3/verify", map[string]any{"s3": loc("plain", false), "key": key3, "sha256": rep3["sha256"], "encrypted": true, "identity": panelPriv}, 202)
	if v = report("/api/remote/backups/3/verify", 1); v["successful"] != false || !strings.Contains(fmt.Sprint(v["error"]), "checksum mismatch") {
		t.Fatalf("gewijzigd object: %v", v)
	}
	// Zelfde bytes maar de checksum van de gewijzigde versie: dan vangt de authenticatie van age het op.
	s3sum := sha256.Sum256(b3)
	h.expect("POST", "/api/servers/"+site+"/backups/3/verify", map[string]any{"s3": loc("plain", false), "key": key3, "sha256": hex.EncodeToString(s3sum[:]), "encrypted": true, "identity": panelPriv}, 202)
	if v = report("/api/remote/backups/3/verify", 2); v["successful"] != false {
		t.Fatalf("gewijzigd object met passende checksum: %v", v)
	}
	// Geen sleutels op schijf.
	_ = filepath.WalkDir(h.cfg.DataDir, func(p string, d os.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() && !strings.Contains(p, "/volumes/") {
			if b, _ := os.ReadFile(p); bytes.Contains(b, []byte(panelPriv)) || bytes.Contains(b, []byte("SKTEST-secret-1")) {
				t.Errorf("geheim op schijf in %s", p)
			}
		}
		return nil
	})
	h.expect("DELETE", "/api/servers/"+site, nil, 204)
}

// tarNames geeft de namen in een tar.zst.
func tarNames(t *testing.T, b []byte) map[string]bool {
	t.Helper()
	zr, err := zstd.NewReader(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	tr := tar.NewReader(zr)
	out := map[string]bool{}
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return out
		}
		if err != nil {
			t.Fatalf("tar: %v", err)
		}
		out[strings.TrimSuffix(h.Name, "/")] = true
	}
}
