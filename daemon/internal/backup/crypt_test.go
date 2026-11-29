package backup

import (
	"archive/tar"
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"

	"panel/daemon/internal/agecrypt"
)

func encryptBytes(t *testing.T, plain []byte, recipients ...string) []byte {
	t.Helper()
	var buf bytes.Buffer
	w, err := EncryptWriter(&buf, recipients)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(plain); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestEncryptDecryptTwoRecipients(t *testing.T) {
	panelPriv, panelPub, _ := agecrypt.Generate()
	recPriv, recPub, _ := agecrypt.Generate()
	otherPriv, _, _ := agecrypt.Generate()
	plain := bytes.Repeat([]byte("backup data "), 50_000) // > 64 KiB: meerdere STREAM-stukken
	ct := encryptBytes(t, plain, panelPub, recPub)
	if !bytes.HasPrefix(ct, []byte(agecrypt.Magic)) || bytes.Contains(ct, []byte("backup data")) {
		t.Fatal("geen age-object of klare tekst zichtbaar")
	}
	for _, id := range []string{panelPriv, recPriv} {
		r, err := Plain(bytes.NewReader(ct), id, true)
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(r)
		if err != nil || !bytes.Equal(got, plain) {
			t.Fatalf("ontsleutelen: %v", err)
		}
	}
	// Een andere sleutel past niet.
	if _, err := Plain(bytes.NewReader(ct), otherPriv, true); err == nil {
		t.Fatal("verwacht fout met een vreemde sleutel")
	}
	// Zonder sleutel: ErrNeedIdentity.
	if _, err := Plain(bytes.NewReader(ct), "", false); !errors.Is(err, ErrNeedIdentity) {
		t.Fatalf("verwacht ErrNeedIdentity: %v", err)
	}
}

func TestDecryptDetectsTamperingAndTruncation(t *testing.T) {
	priv, pub, _ := agecrypt.Generate()
	plain := bytes.Repeat([]byte("x"), 200_000)
	ct := encryptBytes(t, plain, pub)
	read := func(b []byte) error {
		r, err := Plain(bytes.NewReader(b), priv, true)
		if err != nil {
			return err
		}
		_, err = io.Copy(io.Discard, r)
		return err
	}
	if err := read(ct); err != nil {
		t.Fatal(err)
	}
	flipped := bytes.Clone(ct)
	flipped[len(flipped)-100] ^= 1
	if err := read(flipped); err == nil {
		t.Fatal("gewijzigd stuk niet opgemerkt")
	}
	// Afgekapt op een stukgrens (64 KiB + tag): het laatste-stuk-vlag ontbreekt.
	hdrEnd := bytes.Index(ct, []byte("\n---"))
	hdrEnd += bytes.IndexByte(ct[hdrEnd+1:], '\n') + 2
	cut := ct[:hdrEnd+16+(64<<10)+16]
	if err := read(cut); err == nil {
		t.Fatal("afgekapt object niet opgemerkt")
	}
}

func TestPlainOldBackupsAndDowngrade(t *testing.T) {
	old := makeArchive(t, map[string]string{"a.txt": "hoi"})
	r, err := Plain(bytes.NewReader(old), "", false)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := io.ReadAll(r); !bytes.Equal(b, old) {
		t.Fatal("oude backup niet ongewijzigd")
	}
	// Ook met een sleutel erbij: herkend aan de header.
	priv, _, _ := agecrypt.Generate()
	if _, err := Plain(bytes.NewReader(old), priv, false); err != nil {
		t.Fatal(err)
	}
	// Het panel weet dat hij versleuteld moet zijn: een vervangen, onversleuteld object wordt geweigerd.
	if _, err := Plain(bytes.NewReader(old), priv, true); !errors.Is(err, ErrNotEncrypted) {
		t.Fatalf("verwacht ErrNotEncrypted: %v", err)
	}
}

func TestRecipientAndIdentityValidation(t *testing.T) {
	priv, pub, _ := agecrypt.Generate()
	if !ValidRecipients(nil) || !ValidRecipients([]string{pub}) || ValidRecipients([]string{"age1nope"}) || ValidRecipients([]string{priv}) {
		t.Fatal("ValidRecipients")
	}
	many := make([]string, agecrypt.MaxRecipients+1)
	for i := range many {
		many[i] = pub
	}
	if ValidRecipients(many) {
		t.Fatal("te veel recipients toegestaan")
	}
	if !ValidIdentity("") || !ValidIdentity(priv) || ValidIdentity(pub) || ValidIdentity("AGE-SECRET-KEY-1XYZ") {
		t.Fatal("ValidIdentity")
	}
	_, err := Plain(strings.NewReader(agecrypt.Magic+"x"), "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ", true)
	if !errors.Is(err, ErrInvalid) || strings.Contains(err.Error(), "QQQQ") {
		t.Fatalf("fout noemt de sleutel of is geen ErrInvalid: %v", err)
	}
}

// Een vast sleutelpaar, ook gebruikt in apps/web/server/lib/age-keys.test.ts (bech32 in TypeScript).
const (
	vectorIdentity  = "AGE-SECRET-KEY-1NMWVW58GSKF58KZZX32KQ8YGWYLZFTDP4P3NLS3FFQZVW6Q7W2VQ0PPR95"
	vectorRecipient = "age1sd4g2svmznq9g7qcujg3vplxgxtqltmpez30njdrdp2hfv03egzsz0xekm"
)

// Een object van vóór internal/agecrypt (agecrypt/testdata) gaat nog door Plain.
func TestPlainLegacyEncryptedObject(t *testing.T) {
	ct, err := os.ReadFile("../agecrypt/testdata/legacy-backup.age")
	if err != nil {
		t.Fatal(err)
	}
	r, err := Plain(bytes.NewReader(ct), vectorIdentity, true)
	if err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(r)
	if err != nil || !bytes.HasSuffix(b, []byte("legacy server backup\nend\n")) || len(b) != 4000*21+4 {
		t.Fatalf("legacy: %v %d", err, len(b))
	}
}

func TestKeyVectorMatchesPanel(t *testing.T) {
	ct := encryptBytes(t, []byte("vector"), vectorRecipient)
	r, err := DecryptReader(bytes.NewReader(ct), vectorIdentity)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := io.ReadAll(r); string(b) != "vector" {
		t.Fatal("vector")
	}
}

func TestToolDecrypt(t *testing.T) {
	priv, pub, _ := agecrypt.Generate()
	dir := t.TempDir()
	key := filepath.Join(dir, "recovery.txt")
	if err := os.WriteFile(key, []byte("# panel backup recovery key\n# public key: "+pub+"\n"+priv+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	plain := makeArchive(t, map[string]string{"x": "y"})
	in := filepath.Join(dir, "b.tar.zst.age")
	_ = os.WriteFile(in, encryptBytes(t, plain, pub), 0o600)
	out := filepath.Join(dir, "b.tar.zst")
	var stderr bytes.Buffer
	if code := ToolMain([]string{"decrypt", "-i", key, "-o", out, in}, nil, io.Discard, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	if b, _ := os.ReadFile(out); !bytes.Equal(b, plain) {
		t.Fatal("ontsleuteld bestand wijkt af")
	}
	// Via stdin/stdout.
	var so bytes.Buffer
	if code := ToolMain([]string{"decrypt", "-i", key}, bytes.NewReader(encryptBytes(t, plain, pub)), &so, &stderr); code != 0 || !bytes.Equal(so.Bytes(), plain) {
		t.Fatalf("stdin: exit %d", code)
	}
	// Gewijzigd object: fout en geen half bestand.
	bad := encryptBytes(t, plain, pub)
	bad[len(bad)-5] ^= 1
	_ = os.WriteFile(in, bad, 0o600)
	out2 := filepath.Join(dir, "c.tar.zst")
	if code := ToolMain([]string{"decrypt", "-i", key, "-o", out2, in}, nil, io.Discard, &stderr); code == 0 {
		t.Fatal("verwacht fout")
	}
	if _, err := os.Stat(out2); !os.IsNotExist(err) {
		t.Fatal("half ontsleuteld bestand blijft staan")
	}
	// keygen
	so.Reset()
	if code := ToolMain([]string{"keygen"}, nil, &so, &stderr); code != 0 || !strings.Contains(so.String(), "AGE-SECRET-KEY-1") || !strings.Contains(so.String(), "# public key: age1") {
		t.Fatalf("keygen: %q", so.String())
	}
}

func archiveWith(t *testing.T, files map[string]string, dumps map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw, _ := zstd.NewWriter(&buf)
	tw := tar.NewWriter(zw)
	_ = tw.WriteHeader(&tar.Header{Name: "dir/", Typeflag: tar.TypeDir, Mode: 0o755})
	for name, body := range files {
		_ = tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write([]byte(body))
	}
	_ = tw.WriteHeader(&tar.Header{Name: "link", Linkname: "dir/a.txt", Typeflag: tar.TypeSymlink})
	for name, body := range dumps {
		_ = tw.WriteHeader(&tar.Header{Name: DumpDir + "/" + name + ".sql", Mode: 0o600, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write([]byte(body))
	}
	tw.Close()
	zw.Close()
	return buf.Bytes()
}

const goodDump = "-- MariaDB dump 10.19  Distrib 11.8\n--\nCREATE TABLE t (a int);\nINSERT INTO t VALUES (1);\n-- Dump completed on 2026-11-29 10:00:00\n"

func runVerifyTool(t *testing.T, obj []byte, identity string, args ...string) (VerifyResult, int) {
	t.Helper()
	dir := t.TempDir()
	in := filepath.Join(dir, "object")
	_ = os.WriteFile(in, obj, 0o400)
	work := filepath.Join(dir, "work")
	_ = os.Mkdir(work, 0o700)
	t.Setenv("PANEL_BACKUP_IDENTITY", identity)
	var so, se bytes.Buffer
	code := ToolMain(append([]string{"verify-archive", "--in", in, "--out", work}, args...), nil, &so, &se)
	res, ok := parseToolResult(so.String())
	if !ok {
		t.Fatalf("geen resultaatregel: %q %q", so.String(), se.String())
	}
	return res, code
}

func TestVerifyTool(t *testing.T) {
	priv, pub, _ := agecrypt.Generate()
	files := map[string]string{"dir/a.txt": "hallo", "index.php": "<?php"}
	obj := encryptBytes(t, archiveWith(t, files, map[string]string{"site": goodDump}), pub)

	res, code := runVerifyTool(t, obj, priv, "--encrypted")
	if code != 0 || !res.Successful || res.Files != 2 || res.Dirs != 1 || res.Symlinks != 1 || res.Bytes != int64(5+5+len(goodDump)) {
		t.Fatalf("goede backup: %d %+v", code, res)
	}
	if len(res.Databases) != 1 || !res.Databases[0].OK || res.Databases[0].Name != "site" || res.Databases[0].Loaded {
		t.Fatalf("dumps: %+v", res.Databases)
	}

	// Onvolledige dump.
	obj2 := encryptBytes(t, archiveWith(t, files, map[string]string{"site": "-- MariaDB dump 10.19\nCREATE TABLE t (a int);\n"}), pub)
	res, code = runVerifyTool(t, obj2, priv, "--encrypted")
	if code == 0 || res.Successful || !strings.Contains(res.Error, "incomplete") {
		t.Fatalf("onvolledige dump: %+v", res)
	}

	// Gewijzigd object (zelfde lengte): authenticatie faalt.
	bad := bytes.Clone(obj)
	bad[len(bad)-20] ^= 0xff
	res, code = runVerifyTool(t, bad, priv, "--encrypted")
	if code == 0 || res.Successful {
		t.Fatalf("gewijzigd object geaccepteerd: %+v", res)
	}

	// Verkeerde sleutel.
	other, _, _ := agecrypt.Generate()
	if res, code = runVerifyTool(t, obj, other, "--encrypted"); code == 0 || res.Successful {
		t.Fatal("vreemde sleutel geaccepteerd")
	}

	// Oude, onversleutelde backup: werkt zonder sleutel, maar niet als hij versleuteld had moeten zijn.
	plain := archiveWith(t, files, nil)
	if res, code = runVerifyTool(t, plain, ""); code != 0 || !res.Successful || res.Files != 2 {
		t.Fatalf("onversleuteld: %+v", res)
	}
	if res, code = runVerifyTool(t, plain, priv, "--encrypted"); code == 0 || !strings.Contains(res.Error, "should be encrypted") {
		t.Fatalf("downgrade: %+v", res)
	}

	// Pad buiten de map: geweigerd.
	evil := makeArchive(t, map[string]string{"../evil": "x"})
	if res, code = runVerifyTool(t, evil, ""); code == 0 || !strings.Contains(res.Error, "unsafe path") {
		t.Fatalf("traversal: %+v", res)
	}
}
