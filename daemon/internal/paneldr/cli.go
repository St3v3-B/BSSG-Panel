package paneldr

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
)

const cliUsage = `Usage: panel-daemon dr <command> [options]   (used by deploy/panel-backup.sh and deploy/panel-restore.sh)
  keygen                                  new recovery key: prints key=, recipient= and fingerprint= lines
  recipient --key-file F                  public key (recipient) and fingerprint of a recovery key
  seal --recipient R --out FILE           tar on stdin -> age(zstd(tar)) in FILE (+ FILE.sha256); prints sha256= and size=
  open --key-file F --in FILE [--sha256 H] decrypt FILE to a tar stream on stdout (checks H first when given)
  fetch --from LOCATION --out FILE        download a panel backup (path, https://, s3://, sftp://, ftp(s)://, smb://);
                                          prints sha256= from the .sha256 next to it, if there is one
  put --to LOCATION --in FILE             upload FILE and FILE.sha256 to a backup location
  sha256 --in FILE                        SHA-256 of a file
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
	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	fail := func(err error) int {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	switch args[0] {
	case "keygen":
		id, rec, err := GenerateKey()
		if err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdout, "key=%s\nrecipient=%s\nfingerprint=%s\n", id, rec, Fingerprint(rec))
	case "recipient":
		key, err := readKey(*keyFile)
		if err != nil {
			return fail(err)
		}
		rec, err := RecipientOf(key)
		if err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdout, "recipient=%s\nfingerprint=%s\n", rec, Fingerprint(rec))
	case "seal":
		if *out == "" || !ValidRecipient(strings.TrimSpace(*recipient)) {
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
		if err := os.WriteFile(*out+".sha256", []byte(p.SHA256+"  "+filepath.Base(*out)+"\n"), 0o600); err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdout, "sha256=%s\nsize=%d\n", p.SHA256, p.Size)
	case "open":
		key, err := readKey(*keyFile)
		if err != nil {
			return fail(err)
		}
		if *in == "" {
			return fail(errors.New("open needs --in FILE"))
		}
		if *want != "" {
			got, err := fileSHA256(*in)
			if err != nil {
				return fail(err)
			}
			if !strings.EqualFold(got, strings.TrimSpace(*want)) {
				return fail(fmt.Errorf("checksum mismatch: the file has SHA-256 %s, expected %s (damaged or not the right backup)", got, *want))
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
		fmt.Fprintf(stdout, "sha256=%s\n", sc)
	case "put":
		l, err := ParseLocation(*to, nil)
		if err != nil {
			return fail(err)
		}
		sha, err := fileSHA256(*in)
		if err != nil {
			return fail(err)
		}
		if err := Put(ctx, l, *in, sha); err != nil {
			return fail(err)
		}
		fmt.Fprintf(stdout, "sha256=%s\n", sha)
	case "sha256":
		sha, err := fileSHA256(*in)
		if err != nil {
			return fail(err)
		}
		fmt.Fprintln(stdout, sha)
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

func fileSHA256(path string) (string, error) {
	if path == "" {
		return "", errors.New("--in is required")
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
