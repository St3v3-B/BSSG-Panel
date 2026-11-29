package paneldr

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"panel/daemon/internal/agecrypt"
	"panel/daemon/internal/backup"
)

const cliUsage = `Usage: panel-daemon dr <command> [options]   (used by deploy/panel-backup.sh and deploy/panel-restore.sh)
  keygen                                  new recovery key: prints key=, recipient= and fingerprint= lines
  recipient --key-file F                  public key (recipient) and fingerprint of a recovery key
  seal --recipient R --out FILE           tar on stdin -> age(zstd(tar)) in FILE (+ FILE.sha256, FILE.md5);
                                          prints sha256=, md5= and size=
  open --key-file F --in FILE [--sha256 H] [--md5 M]
                                          decrypt FILE to a tar stream on stdout (checks H and M first when given)
  fetch --from LOCATION --out FILE        download a panel backup (path, https://, s3://, sftp://, ftp(s)://, smb://);
                                          prints sha256= and md5= from the .sha256/.md5 next to it, if there are any
  put --to LOCATION --in FILE             upload FILE, FILE.sha256 and FILE.md5 to a backup location
  sha256 --in FILE                        SHA-256 of a file
  md5 --in FILE                           MD5 of a file (SHA-256 is the primary check; MD5 is for md5sum, S3 and NAS tools)
Secrets for locations come from the environment (DR_PASSWORD, DR_S3_*, DR_SFTP_HOST_KEY); see docs/disaster-recovery.md.
`

// Main voert `panel-daemon dr …` uit en geeft de exitcode.
func Main(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprint(stderr, cliUsage)
		if len(args) == 0 {
			return 2
		}
		return 0
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	fs := flag.NewFlagSet("dr "+args[0], flag.ContinueOnError)
	fs.SetOutput(stderr)
	recipient := fs.String("recipient", "", "")
	keyFile := fs.String("key-file", "", "")
	in := fs.String("in", "", "")
	out := fs.String("out", "", "")
	from := fs.String("from", "", "")
	to := fs.String("to", "", "")
	want := fs.String("sha256", "", "")
	wantMD5 := fs.String("md5", "", "")
	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	fail := func(err error) int {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	switch args[0] {
	case "keygen":
		id, rec, err := agecrypt.Generate()
		if err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdout, "key=%s\nrecipient=%s\nfingerprint=%s\n", id, rec, agecrypt.Fingerprint(rec))
	case "recipient":
		key, err := readKey(*keyFile)
		if err != nil {
			return fail(err)
		}
		rec, err := agecrypt.RecipientOf(key)
		if err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdout, "recipient=%s\nfingerprint=%s\n", rec, agecrypt.Fingerprint(rec))
	case "seal":
		if *out == "" || !agecrypt.ValidRecipient(strings.TrimSpace(*recipient)) {
			return fail(errors.New("seal needs --out FILE and --recipient age1…"))
		}
		tmp := *out + ".part"
		f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			return fail(err)
		}
		p, err := Pack(AgeSealer{}, f, stdin, strings.TrimSpace(*recipient))
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			os.Remove(tmp)
			return fail(err)
		}
		if err := os.Rename(tmp, *out); err != nil {
			return fail(err)
		}
		if err := os.WriteFile(*out+".sha256", []byte(sidecarLine(p.SHA256, *out)), 0o600); err != nil {
			return fail(err)
		}
		if err := os.WriteFile(*out+".md5", []byte(sidecarLine(p.MD5, *out)), 0o600); err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdout, "sha256=%s\nmd5=%s\nsize=%d\n", p.SHA256, p.MD5, p.Size)
	case "open":
		key, err := readKey(*keyFile)
		if err != nil {
			return fail(err)
		}
		if *in == "" {
			return fail(errors.New("open needs --in FILE"))
		}
		if *want != "" || *wantMD5 != "" {
			sha, md5, err := fileSums(*in)
			if err != nil {
				return fail(err)
			}
			if *want != "" && !strings.EqualFold(sha, strings.TrimSpace(*want)) {
				return fail(fmt.Errorf("checksum mismatch: the file has SHA-256 %s, expected %s (damaged or not the right backup)", sha, *want))
			}
			if *wantMD5 != "" && !strings.EqualFold(md5, strings.TrimSpace(*wantMD5)) {
				return fail(fmt.Errorf("checksum mismatch: the file has MD5 %s, expected %s (damaged or not the right backup)", md5, *wantMD5))
			}
		}
		f, err := os.Open(*in)
		if err != nil {
			return fail(err)
		}
		defer f.Close()
		r, err := Unpack(AgeSealer{}, f, key)
		if err != nil {
			return fail(err)
		}
		defer r.Close()
		if _, err := io.Copy(stdout, r); err != nil {
			return fail(fmt.Errorf("decrypting: %w (damaged or truncated backup)", err))
		}
	case "fetch":
		l, err := ParseLocation(*from, nil)
		if err != nil {
			return fail(err)
		}
		if *out == "" {
			return fail(errors.New("fetch needs --out FILE"))
		}
		sc, err := Fetch(ctx, l, *out)
		if err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdout, "sha256=%s\nmd5=%s\n", sc.SHA256, sc.MD5)
	case "put":
		l, err := ParseLocation(*to, nil)
		if err != nil {
			return fail(err)
		}
		sha, md5, err := fileSums(*in)
		if err != nil {
			return fail(err)
		}
		if err := Put(ctx, l, *in, sha, md5); err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdout, "sha256=%s\nmd5=%s\n", sha, md5)
	case "sha256", "md5":
		sha, md5, err := fileSums(*in)
		if err != nil {
			return fail(err)
		}
		if args[0] == "md5" {
			fmt.Fprintln(stdout, md5)
		} else {
			fmt.Fprintln(stdout, sha)
		}
	default:
		fmt.Fprint(stderr, cliUsage)
		return 2
	}
	return 0
}

func readKey(path string) (string, error) {
	if path == "" {
		return "", errors.New("--key-file is required (the recovery key is never passed on the command line)")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// fileSums geeft SHA-256 en MD5 van een bestand (één keer lezen).
func fileSums(path string) (string, string, error) {
	if path == "" {
		return "", "", errors.New("--in is required")
	}
	f, err := os.Open(path)
	if err != nil {
		return "", "", err
	}
	defer f.Close()
	h := backup.NewChecksums()
	if _, err := io.Copy(h, f); err != nil {
		return "", "", err
	}
	return h.SHA256(), h.MD5(), nil
}
