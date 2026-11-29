package backup

// Hersteltest van een mailbackup (één mailbox, docs/backups.md "Automatic restore tests"): in de wegwerpcontainer
// (zonder netwerk) draait `panel-daemon backup-tool verify-maildir`. Die ontsleutelt het object, pakt het volledig uit
// met dezelfde veilige extract als een serverherstel en controleert dat het een geldige Maildir is:
//
//   - een leeg archief (mailbox die nooit mail kreeg) is geldig;
//   - anders is er een map `Maildir` met `cur` en `new`, en heeft elke submap (`Maildir/.<map>`) ook `cur` en `new`;
//   - elk bericht in een `cur`/`new` is een gewoon, niet-leeg bestand dat begint met een kopregel (`Naam:`), of met de
//     magic van een gecomprimeerd bericht (gzip, bzip2, xz, zstd, lz4: Dovecots mail_compress).
//
// Het resultaat staat op één regel `PANEL-VERIFY-RESULT {json}` (MaildirResult) op stdout.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// MaildirResult is MailVerifyResult uit openapi.yaml.
type MaildirResult struct {
	Successful  bool   `json:"successful"`
	Error       string `json:"error,omitempty"`
	Encrypted   bool   `json:"encrypted"`
	ObjectBytes int64  `json:"object_bytes"`
	MD5Checked  bool   `json:"md5_checked"`
	// Empty: het archief is leeg (de mailbox kreeg nooit mail); dat is geldig.
	Empty    bool  `json:"empty"`
	Folders  int   `json:"folders"`  // INBOX + submappen
	Messages int   `json:"messages"` // berichten in cur/ en new/
	Files    int   `json:"files"`
	Dirs     int   `json:"dirs"`
	Bytes    int64 `json:"bytes"`
	// Invalid: berichten die geen e-mail lijken (leeg of zonder kopregel).
	Invalid    int   `json:"invalid"`
	DurationMS int64 `json:"duration_ms"`
}

// compression-magics die Dovecot (mail_compress / zlib-plugin) voor berichten gebruikt.
var mailMagics = [][]byte{{0x1f, 0x8b}, []byte("BZh"), {0xfd, '7', 'z', 'X', 'Z', 0}, {0x28, 0xb5, 0x2f, 0xfd}, {0x04, 0x22, 0x4d, 0x18}}

// looksLikeMail: begint met een kopregel (`Naam:` met tekens zoals RFC 5322 ze toestaat) of met een compressie-magic.
func looksLikeMail(head []byte) bool {
	if len(head) == 0 {
		return false
	}
	for _, m := range mailMagics {
		if bytes.HasPrefix(head, m) {
			return true
		}
	}
	for i, c := range head {
		switch {
		case c == ':':
			return i > 0
		case c < 33 || c > 126:
			return false
		}
	}
	return false
}

func toolVerifyMaildir(args []string, stdout, stderr io.Writer) int {
	fset := flag.NewFlagSet("verify-maildir", flag.ContinueOnError)
	fset.SetOutput(stderr)
	in := fset.String("in", "", "mail backup object")
	out := fset.String("out", "", "empty work directory")
	wantEnc := fset.Bool("encrypted", false, "the object must be encrypted")
	if err := fset.Parse(args); err != nil || *in == "" || *out == "" {
		return 2
	}
	res := MaildirResult{}
	if err := VerifyMaildirArchive(*in, *out, os.Getenv("PANEL_BACKUP_IDENTITY"), *wantEnc, &res); err != nil {
		res.Successful, res.Error = false, err.Error()
	} else {
		res.Successful = true
	}
	b, _ := json.Marshal(res)
	fmt.Fprintln(stdout, ResultPrefix+string(b))
	if !res.Successful {
		return 1
	}
	return 0
}

// VerifyMaildirArchive pakt het mailbackup-object in (een bestand) volledig uit in out/files en controleert de Maildir.
func VerifyMaildirArchive(in, out, identity string, wantEnc bool, res *MaildirResult) error {
	f, err := os.Open(in)
	if err != nil {
		return err
	}
	defer f.Close()
	plain, err := Plain(f, identity, wantEnc)
	if err != nil {
		return err
	}
	files, scratch := filepath.Join(out, "files"), filepath.Join(out, "other")
	for _, d := range []string{files, scratch} {
		if err := os.Mkdir(d, 0o700); err != nil {
			return err
		}
	}
	fr, err := os.OpenRoot(files)
	if err != nil {
		return err
	}
	defer fr.Close()
	sr, err := os.OpenRoot(scratch)
	if err != nil {
		return err
	}
	defer sr.Close()
	var st ExtractStats
	if err := extract(context.Background(), plain, fr, sr, os.Getuid(), os.Getgid(), &st); err != nil {
		return fmt.Errorf("extract: %w", err)
	}
	if _, err := io.Copy(io.Discard, plain); err != nil {
		return fmt.Errorf("extract: %w", err)
	}
	res.Files, res.Dirs, res.Bytes = st.Files+st.Dumps, st.Dirs, st.Bytes
	return checkMaildir(fr, res)
}

// checkMaildir controleert de uitgepakte mailbox (zie het pakketcommentaar bovenaan dit bestand).
func checkMaildir(root *os.Root, res *MaildirResult) error {
	fsys := root.FS()
	ents, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return err
	}
	if len(ents) == 0 {
		res.Empty = true
		return nil
	}
	isDir := func(p string) bool {
		info, err := fs.Stat(fsys, p)
		return err == nil && info.IsDir()
	}
	if !isDir("Maildir") {
		return errors.New("not a valid Maildir: no Maildir directory in the backup")
	}
	folders := []string{"Maildir"}
	sub, err := fs.ReadDir(fsys, "Maildir")
	if err != nil {
		return err
	}
	for _, e := range sub {
		if e.IsDir() && strings.HasPrefix(e.Name(), ".") && e.Name() != "." && e.Name() != ".." {
			folders = append(folders, path.Join("Maildir", e.Name()))
		}
	}
	head := make([]byte, 256)
	for _, dir := range folders {
		for _, part := range []string{"cur", "new"} {
			if !isDir(path.Join(dir, part)) {
				name := "INBOX"
				if dir != "Maildir" {
					name = strings.TrimPrefix(path.Base(dir), ".")
				}
				return fmt.Errorf("not a valid Maildir: folder %s has no %s directory", name, part)
			}
		}
		res.Folders++
		for _, part := range []string{"cur", "new"} {
			msgs, err := fs.ReadDir(fsys, path.Join(dir, part))
			if err != nil {
				return err
			}
			for _, m := range msgs {
				if m.IsDir() {
					continue
				}
				res.Messages++
				if !m.Type().IsRegular() {
					res.Invalid++
					continue
				}
				f, err := root.Open(path.Join(dir, part, m.Name()))
				if err != nil {
					return err
				}
				n, _ := io.ReadFull(f, head)
				f.Close()
				if !looksLikeMail(head[:n]) {
					res.Invalid++
				}
			}
		}
	}
	if res.Invalid > 0 {
		return fmt.Errorf("not a valid Maildir: %d of %d messages do not look like e-mail", res.Invalid, res.Messages)
	}
	return nil
}
