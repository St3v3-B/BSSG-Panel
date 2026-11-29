package paneldr

import (
	"archive/tar"
	"bytes"
	"crypto/rand"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"panel/daemon/internal/agecrypt"
)

// Vaste sleutel gemaakt door apps/web/server/lib/age-keys.ts (zelfde vector in age-keys.test.ts): het panel en de
// daemon moeten dezelfde sleutels en vingerafdruk zien.
const (
	tsIdentity    = "AGE-SECRET-KEY-1VPP4Q9HQ6S0SWRPNZPCJEMNLA9LZHZ3XME53SDRZGG0L8PJ0D3DQLDQ3QZ"
	tsRecipient   = "age1hq5z2m37783sn7l8tphvqs4gjk3adf3hlyagqvd9l0l8v3rg84yqw62qtj"
	tsFingerprint = "1008e98efa91151c"
)

func TestKeysFromPanel(t *testing.T) {
	rec, err := agecrypt.RecipientOf(tsIdentity)
	if err != nil || rec != tsRecipient {
		t.Fatalf("recipient %q %v", rec, err)
	}
	if agecrypt.Fingerprint(tsRecipient) != tsFingerprint {
		t.Fatalf("fingerprint %s", agecrypt.Fingerprint(tsRecipient))
	}
	// Kleine letters en een sleutelbestand met commentaar werken ook.
	if rec, err := agecrypt.RecipientOf("# created: today\n" + strings.ToLower(tsIdentity) + "\n"); err != nil || rec != tsRecipient {
		t.Fatalf("key file: %q %v", rec, err)
	}
	if _, err := agecrypt.RecipientOf("AGE-SECRET-KEY-1NOPE"); err == nil {
		t.Fatal("bad key accepted")
	}
	if !agecrypt.ValidRecipient(tsRecipient) || agecrypt.ValidRecipient("age1xyz") {
		t.Fatal("ValidRecipient")
	}
}

// Een panelbackup van vóór internal/agecrypt (gemaakt met de vorige AgeSealer) is nog te openen.
func TestUnpackLegacyPanelBackup(t *testing.T) {
	f, err := os.Open("../agecrypt/testdata/legacy-panel-backup.tar.zst.age")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if gs, gm, _ := fileSums(f.Name()); gs != "246a4b0f3a318ecf645ce5d60db5c75cd9051bd491d0446fe488dbc1ef98a9cf" || gm != "6803be2479e5470bf34139a61735b174" {
		t.Fatalf("fixture changed: %s %s", gs, gm)
	}
	r, err := Unpack(AgeSealer{}, f, tsIdentity)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	got := readTar(t, r)
	if string(got["manifest.json"]) != `{"format":1}` || string(got["postgres.sql"]) != "-- legacy panel backup\n" {
		t.Fatalf("contents: %v", got)
	}
}

func makeTar(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	for name, data := range files {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		tw.Write(data)
	}
	tw.Close()
	return b.Bytes()
}

func readTar(t *testing.T, r io.Reader) map[string][]byte {
	t.Helper()
	out := map[string][]byte{}
	tr := tar.NewReader(r)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return out
		}
		if err != nil {
			t.Fatalf("tar: %v", err)
		}
		b, _ := io.ReadAll(tr)
		out[h.Name] = b
	}
}

func TestPackUnpack(t *testing.T) {
	big := make([]byte, 3<<20+17) // meer dan één age-blok (64 KiB) en één zstd-blok
	rand.Read(big)
	src := makeTar(t, map[string][]byte{"manifest.json": []byte(`{"format":1}`), "postgres.sql": big})
	var enc bytes.Buffer
	p, err := Pack(AgeSealer{}, &enc, bytes.NewReader(src), tsRecipient)
	if err != nil {
		t.Fatal(err)
	}
	if p.Size != int64(enc.Len()) || len(p.SHA256) != 64 {
		t.Fatalf("packed %+v, len %d", p, enc.Len())
	}
	if bytes.Contains(enc.Bytes(), []byte(`"format":1`)) {
		t.Fatal("plaintext in the archive")
	}
	r, err := Unpack(AgeSealer{}, bytes.NewReader(enc.Bytes()), tsIdentity)
	if err != nil {
		t.Fatal(err)
	}
	got := readTar(t, r)
	if !bytes.Equal(got["postgres.sql"], big) || string(got["manifest.json"]) != `{"format":1}` {
		t.Fatal("contents differ")
	}

	// Andere sleutel: duidelijke fout.
	other, _, _ := agecrypt.Generate()
	if _, err := Unpack(AgeSealer{}, bytes.NewReader(enc.Bytes()), other); !errors.Is(err, ErrWrongKey) {
		t.Fatalf("wrong key: %v", err)
	}
	// Eén bit omgedraaid midden in de data: lezen faalt (geauthenticeerd per blok).
	bad := bytes.Clone(enc.Bytes())
	bad[len(bad)/2] ^= 1
	if err := drain(Unpack(AgeSealer{}, bytes.NewReader(bad), tsIdentity)); err == nil {
		t.Fatal("tampered archive was read without error")
	}
	// Afgekapt: ook een fout, geen stil kortere backup.
	if err := drain(Unpack(AgeSealer{}, bytes.NewReader(enc.Bytes()[:enc.Len()-100]), tsIdentity)); err == nil {
		t.Fatal("truncated archive was read without error")
	}
}

func drain(r io.ReadCloser, err error) error {
	if err != nil {
		return err
	}
	defer r.Close()
	_, err = io.Copy(io.Discard, r)
	return err
}

func TestCLISealOpen(t *testing.T) {
	dir := t.TempDir()
	var out, errb bytes.Buffer
	if Main([]string{"keygen"}, nil, &out, &errb) != 0 {
		t.Fatal(errb.String())
	}
	kv := map[string]string{}
	for _, l := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		k, v, _ := strings.Cut(l, "=")
		kv[k] = v
	}
	if !strings.HasPrefix(kv["key"], "AGE-SECRET-KEY-1") || agecrypt.Fingerprint(kv["recipient"]) != kv["fingerprint"] {
		t.Fatalf("keygen: %v", kv)
	}
	keyFile := filepath.Join(dir, "key.txt")
	os.WriteFile(keyFile, []byte(kv["key"]+"\n"), 0o600)
	arch := filepath.Join(dir, "panel-backup-x.tar.zst.age")
	src := makeTar(t, map[string][]byte{"panel.env": []byte("PANEL_DOMAIN=panel.test\n")})
	out.Reset()
	if Main([]string{"seal", "--recipient", kv["recipient"], "--out", arch}, bytes.NewReader(src), &out, &errb) != 0 {
		t.Fatal(errb.String())
	}
	side, _ := os.ReadFile(arch + ".sha256")
	sha := strings.TrimPrefix(strings.Split(out.String(), "\n")[0], "sha256=")
	if !strings.HasPrefix(string(side), sha+"  panel-backup-x.tar.zst.age") {
		t.Fatalf("sidecar %q vs %q", side, sha)
	}
	md5 := strings.TrimPrefix(strings.Split(out.String(), "\n")[1], "md5=")
	sideMD5, _ := os.ReadFile(arch + ".md5")
	if len(md5) != 32 || string(sideMD5) != md5+"  panel-backup-x.tar.zst.age\n" {
		t.Fatalf("md5 sidecar %q vs %q", sideMD5, md5)
	}
	// Dezelfde waarden als sha256sum/md5sum zouden geven.
	if gs, gm, _ := fileSums(arch); gs != sha || gm != md5 {
		t.Fatalf("sums %s %s", gs, gm)
	}
	out.Reset()
	if Main([]string{"md5", "--in", arch}, nil, &out, &errb) != 0 || strings.TrimSpace(out.String()) != md5 {
		t.Fatalf("md5: %q", out.String())
	}
	out.Reset()
	if Main([]string{"open", "--key-file", keyFile, "--in", arch, "--sha256", sha, "--md5", md5}, nil, &out, &errb) != 0 {
		t.Fatal(errb.String())
	}
	if string(readTar(t, &out)["panel.env"]) != "PANEL_DOMAIN=panel.test\n" {
		t.Fatal("open: wrong contents")
	}
	errb.Reset()
	if Main([]string{"open", "--key-file", keyFile, "--in", arch, "--sha256", strings.Repeat("0", 64)}, nil, io.Discard, &errb) == 0 || !strings.Contains(errb.String(), "checksum mismatch") {
		t.Fatalf("mismatch not detected: %s", errb.String())
	}
	errb.Reset()
	if Main([]string{"open", "--key-file", keyFile, "--in", arch, "--sha256", sha, "--md5", strings.Repeat("0", 32)}, nil, io.Discard, &errb) == 0 || !strings.Contains(errb.String(), "has MD5") {
		t.Fatalf("md5 mismatch not detected: %s", errb.String())
	}
	// Fetch van een lokaal pad leest de sidecars mee.
	cp := filepath.Join(dir, "copy.age")
	out.Reset()
	if Main([]string{"fetch", "--from", arch, "--out", cp}, nil, &out, &errb) != 0 || strings.TrimSpace(out.String()) != "sha256="+sha+"\nmd5="+md5 {
		t.Fatalf("fetch: %q %s", out.String(), errb.String())
	}
}

func TestParseLocation(t *testing.T) {
	env := func(m map[string]string) Env { return func(k string) string { return m[k] } }
	cases := []struct {
		raw  string
		env  map[string]string
		want func(Location) bool
		err  string
	}{
		{raw: "/root/b.age", want: func(l Location) bool { return l.Local == "/root/b.age" }},
		{raw: "https://s3.example.test/b/k?X-Amz-Signature=1", want: func(l Location) bool { return l.HTTP != "" }},
		{raw: "s3://bucket/panel/k.age", err: "DR_S3_ENDPOINT"},
		{raw: "s3://bucket/panel/k.age", env: map[string]string{"DR_S3_ENDPOINT": "https://s3.example.test", "DR_S3_ACCESS_KEY": "a", "DR_S3_SECRET_KEY": "b"},
			want: func(l Location) bool {
				return l.Store.Bucket == "bucket" && l.Key == "panel/k.age" && l.Store.PathStyle && l.Store.SecretKey == "b"
			}},
		{raw: "sftp://backup@192.0.2.10:2222/upload/panel/k.age", err: "DR_SFTP_HOST_KEY"},
		{raw: "sftp://backup:pw@192.0.2.10/k.age", err: "password in the URL"},
		{raw: "sftp://backup@192.0.2.10:2222/upload/panel/k.age", env: map[string]string{"DR_PASSWORD": "pw", "DR_SFTP_HOST_KEY": "ssh-ed25519 AAAA"},
			want: func(l Location) bool {
				return l.Store.Kind == "sftp" && l.Store.Port == 2222 && l.Store.Path == "upload/panel" && l.Key == "k.age" && l.Store.Password == "pw"
			}},
		{raw: "ftps://backup@192.0.2.10//srv/k.age", env: map[string]string{"DR_PASSWORD": "pw"},
			want: func(l Location) bool {
				return l.Store.Kind == "ftp" && l.Store.FTPTLS && l.Store.Path == "/srv" && l.Key == "k.age"
			}},
		{raw: "smb://WORK;backup@192.0.2.10/share/dr/k.age", env: map[string]string{"DR_PASSWORD": "pw"},
			want: func(l Location) bool {
				return l.Store.Kind == "smb" && l.Store.Share == "share" && l.Store.Domain == "WORK" && l.Store.Username == "backup" && l.Store.Path == "dr" && l.Key == "k.age"
			}},
		{raw: "ftp://backup@192.0.2.10/dir/", err: "name the backup file"},
		{raw: "gopher://x/y", err: "unknown location type"},
	}
	for _, c := range cases {
		l, err := ParseLocation(c.raw, env(c.env))
		if c.err != "" {
			if err == nil || !strings.Contains(err.Error(), c.err) {
				t.Errorf("%s: want error %q, got %v", c.raw, c.err, err)
			}
			continue
		}
		if err != nil || !c.want(l) {
			t.Errorf("%s: %+v %v", c.raw, l, err)
		}
	}
}
