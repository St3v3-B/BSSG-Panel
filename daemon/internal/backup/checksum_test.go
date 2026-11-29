package backup

import (
	"archive/tar"
	"bytes"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"panel/daemon/internal/agecrypt"
)

func TestChecksumsSameAsStdlib(t *testing.T) {
	data := bytes.Repeat([]byte("panel backup "), 100_000)
	c := NewChecksums()
	_, _ = io.Copy(c, bytes.NewReader(data))
	s, m := sha256.Sum256(data), md5.Sum(data)
	if c.SHA256() != hex.EncodeToString(s[:]) || c.MD5() != hex.EncodeToString(m[:]) || c.Size() != int64(len(data)) {
		t.Fatal("checksums differ from crypto/sha256 and crypto/md5")
	}
	if err := c.Verify(c.SHA256(), c.MD5()); err != nil {
		t.Fatal(err)
	}
	// Oude backups: alleen SHA-256.
	if err := c.Verify(strings.ToUpper(c.SHA256()), ""); err != nil {
		t.Fatal(err)
	}
	if err := c.Verify(strings.Repeat("0", 64), c.MD5()); !errors.Is(err, ErrChecksum) || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("sha: %v", err)
	}
	if err := c.Verify(c.SHA256(), strings.Repeat("0", 32)); !errors.Is(err, ErrChecksum) || !strings.Contains(err.Error(), "MD5 is "+c.MD5()) {
		t.Fatalf("md5: %v", err)
	}
	if !ValidMD5("") || !ValidMD5(c.MD5()) || ValidMD5("xyz") || ValidMD5(strings.ToUpper(c.MD5())) {
		t.Fatal("ValidMD5")
	}
}

func TestCheckedReader(t *testing.T) {
	data := []byte(strings.Repeat("x", 5000))
	c := NewChecksums()
	c.Write(data)
	read := func(sha, md string, size int64, body []byte) error {
		cr := &checkedReader{r: bytes.NewReader(body), sums: NewChecksums(), sha: sha, md5: md, size: size}
		_, err := io.ReadAll(cr)
		if err == nil {
			err = cr.finish()
		}
		return err
	}
	if err := read(c.SHA256(), c.MD5(), int64(len(data)), data); err != nil {
		t.Fatal(err)
	}
	if err := read(c.SHA256(), "", -1, data); err != nil {
		t.Fatal(err)
	}
	if err := read(c.SHA256(), strings.Repeat("a", 32), -1, data); !errors.Is(err, ErrChecksum) {
		t.Fatalf("md5 mismatch: %v", err)
	}
	if err := read(c.SHA256(), c.MD5(), int64(len(data)), data[:100]); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Fatalf("short: %v", err)
	}
	if err := read("", "", -1, []byte("anything")); err != nil {
		t.Fatalf("no check: %v", err)
	}
}

// mailTar maakt een tar.zst zoals de mailbackup (tar -C <mailbox> .) hem maakt.
func mailTar(t *testing.T, files map[string]string, dirs ...string) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := compressTar(&buf, func(tw *tar.Writer) error {
		for _, d := range dirs {
			if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeDir, Name: "./" + d + "/", Mode: 0o700}); err != nil {
				return err
			}
		}
		for n, c := range files {
			if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: "./" + n, Mode: 0o600, Size: int64(len(c))}); err != nil {
				return err
			}
			if _, err := tw.Write([]byte(c)); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestVerifyMaildirTool(t *testing.T) {
	priv, pub, _ := agecrypt.Generate()
	msg := "Return-Path: <a@panel.test>\r\nSubject: hoi\r\n\r\nbody\r\n"
	dirs := []string{"Maildir", "Maildir/cur", "Maildir/new", "Maildir/tmp", "Maildir/.Sent", "Maildir/.Sent/cur", "Maildir/.Sent/new"}
	good := mailTar(t, map[string]string{"Maildir/cur/1.panel:2,S": msg, "Maildir/new/2.panel": msg, "Maildir/.Sent/cur/3.panel:2,S": msg, "Maildir/dovecot-uidlist": "3 V1 N4\n"}, dirs...)
	run := func(obj []byte, identity string, enc bool) (MaildirResult, int) {
		t.Helper()
		dir := t.TempDir()
		in := filepath.Join(dir, "object")
		_ = os.WriteFile(in, obj, 0o400)
		work := filepath.Join(dir, "work")
		_ = os.Mkdir(work, 0o700)
		args := []string{"verify-maildir", "--in", in, "--out", work}
		if enc {
			args = append(args, "--encrypted")
		}
		t.Setenv("PANEL_BACKUP_IDENTITY", identity)
		var out, errb bytes.Buffer
		code := ToolMain(args, nil, &out, &errb)
		var res MaildirResult
		if !ParseResultLine(out.String(), &res) {
			t.Fatalf("no result line: %q %s", out.String(), errb.String())
		}
		return res, code
	}
	res, code := run(encryptBytes(t, good, pub), priv, true)
	if code != 0 || !res.Successful || res.Messages != 3 || res.Folders != 2 || res.Empty || res.Invalid != 0 {
		t.Fatalf("good maildir: %d %+v", code, res)
	}
	// Leeg archief (mailbox kreeg nooit mail) is geldig.
	res, code = run(mailTar(t, nil), "", false)
	if code != 0 || !res.Successful || !res.Empty {
		t.Fatalf("empty: %d %+v", code, res)
	}
	// Geen Maildir.
	res, _ = run(mailTar(t, map[string]string{"notes.txt": "x"}), "", false)
	if res.Successful || !strings.Contains(res.Error, "no Maildir directory") {
		t.Fatalf("no maildir: %+v", res)
	}
	// Submap zonder new/.
	res, _ = run(mailTar(t, map[string]string{"Maildir/cur/1": msg}, "Maildir", "Maildir/cur", "Maildir/new", "Maildir/.Archief", "Maildir/.Archief/cur"), "", false)
	if res.Successful || !strings.Contains(res.Error, "folder Archief has no new") {
		t.Fatalf("folder without new: %+v", res)
	}
	// Een "bericht" dat geen e-mail is.
	res, _ = run(mailTar(t, map[string]string{"Maildir/cur/1": msg, "Maildir/cur/2": "\x00\x01binary"}, "Maildir", "Maildir/cur", "Maildir/new"), "", false)
	if res.Successful || res.Invalid != 1 || !strings.Contains(res.Error, "1 of 2 messages") {
		t.Fatalf("invalid message: %+v", res)
	}
	// Gecomprimeerd bericht (zstd-magic) telt als mail.
	res, _ = run(mailTar(t, map[string]string{"Maildir/cur/1": "\x28\xb5\x2f\xfdrest"}, "Maildir", "Maildir/cur", "Maildir/new"), "", false)
	if !res.Successful {
		t.Fatalf("compressed message: %+v", res)
	}
	// Versleuteld verwacht, onversleuteld object: geweigerd.
	if res, _ = run(good, priv, true); res.Successful {
		t.Fatalf("downgrade accepted: %+v", res)
	}
	// Onveilig pad in het archief.
	var buf bytes.Buffer
	_ = compressTar(&buf, func(tw *tar.Writer) error {
		_ = tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: "../evil", Mode: 0o600, Size: 1})
		_, err := tw.Write([]byte("x"))
		return err
	})
	if res, _ = run(buf.Bytes(), "", false); res.Successful || !strings.Contains(res.Error, "unsafe path") {
		t.Fatalf("unsafe path: %+v", res)
	}
	b, _ := json.Marshal(res)
	if bytes.Contains(b, []byte(priv)) {
		t.Fatal("key in the result")
	}
}
