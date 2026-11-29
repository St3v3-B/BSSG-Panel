package backup

// `panel-daemon backup-tool …`: hulpprogramma's die zonder daemon of panel werken.
//
//	backup-tool decrypt -i <sleutelbestand> [-o uit.tar.zst] [in.tar.zst.age]   ontsleutelen (stdin/stdout als niets gegeven)
//	backup-tool keygen                                                           nieuw sleutelpaar (zoals age-keygen)
//	backup-tool verify-archive --in F --out DIR [--encrypted] [--load-databases] hersteltest (in de testcontainer)
//	backup-tool verify-maildir --in F --out DIR [--encrypted]                    hersteltest van een mailbackup
//
// Het sleutelbestand is een age-identity-bestand (regels met # zijn commentaar), zoals het panel de herstelsleutel
// geeft. `age -d -i sleutel.txt` werkt net zo.

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"panel/daemon/internal/agecrypt"
)

// ToolMain voert een backup-tool-subcommando uit en geeft de exitcode.
func ToolMain(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: panel-daemon backup-tool decrypt|keygen|verify-archive|verify-maildir …")
		return 2
	}
	switch args[0] {
	case "decrypt":
		return toolDecrypt(args[1:], stdin, stdout, stderr)
	case "keygen":
		priv, pub, err := agecrypt.Generate()
		if err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		fmt.Fprintf(stdout, "# created: %s\n# public key: %s\n%s\n", time.Now().UTC().Format(time.RFC3339), pub, priv)
		return 0
	case "verify-archive":
		return toolVerify(args[1:], stdout, stderr)
	case "verify-maildir":
		return toolVerifyMaildir(args[1:], stdout, stderr)
	}
	fmt.Fprintln(stderr, "unknown command:", args[0])
	return 2
}

func toolDecrypt(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("decrypt", flag.ContinueOnError)
	fs.SetOutput(stderr)
	keyFile := fs.String("i", "", "identity file (the recovery key or the panel key)")
	outFile := fs.String("o", "", "output file (default: stdout)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *keyFile == "" || fs.NArg() > 1 {
		fmt.Fprintln(stderr, "usage: panel-daemon backup-tool decrypt -i key.txt [-o out.tar.zst] [in.tar.zst.age]")
		return 2
	}
	kf, err := os.ReadFile(*keyFile)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	key := string(kf)
	if _, err := agecrypt.ParseIdentities(key); err != nil {
		fmt.Fprintln(stderr, "reading key:", err)
		return 1
	}
	in := stdin
	if fs.NArg() == 1 {
		f, err := os.Open(fs.Arg(0))
		if err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		defer f.Close()
		in = f
	}
	out := stdout
	var of *os.File
	if *outFile != "" {
		of, err = os.OpenFile(*outFile, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		out = of
	}
	r, err := agecrypt.Decrypt(in, key)
	if err == nil {
		_, err = io.Copy(out, r)
	}
	if of != nil {
		if cerr := of.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			_ = os.Remove(*outFile) // geen half ontsleuteld bestand laten staan
		}
	}
	if err != nil {
		fmt.Fprintln(stderr, "decrypt:", err)
		return 1
	}
	return 0
}

// toolVerify pakt het object volledig uit in out/files en out/dumps en controleert de dumps. Het resultaat staat op
// één regel `PANEL-VERIFY-RESULT {json}` op stdout (ook bij een fout); de exitcode is 0 bij succes.
func toolVerify(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("verify-archive", flag.ContinueOnError)
	fs.SetOutput(stderr)
	in := fs.String("in", "", "backup object")
	out := fs.String("out", "", "empty work directory")
	wantEnc := fs.Bool("encrypted", false, "the object must be encrypted")
	loadDB := fs.Bool("load-databases", false, "load the dumps into a temporary MariaDB (needs mariadbd)")
	if err := fs.Parse(args); err != nil || *in == "" || *out == "" {
		return 2
	}
	res := VerifyResult{}
	err := verifyArchive(*in, *out, os.Getenv("PANEL_BACKUP_IDENTITY"), *wantEnc, *loadDB, &res, stderr)
	if err != nil {
		res.Successful, res.Error = false, err.Error()
	} else {
		res.Successful = true
		for _, d := range res.Databases {
			if !d.OK {
				res.Successful, res.Error = false, "database "+d.Name+": "+d.Error
				break
			}
		}
	}
	b, _ := json.Marshal(res)
	fmt.Fprintln(stdout, ResultPrefix+string(b))
	if !res.Successful {
		return 1
	}
	return 0
}

func verifyArchive(in, out, identity string, wantEnc, loadDB bool, res *VerifyResult, logw io.Writer) error {
	f, err := os.Open(in)
	if err != nil {
		return err
	}
	defer f.Close()
	plain, err := Plain(f, identity, wantEnc)
	if err != nil {
		return err
	}
	files, dumps := filepath.Join(out, "files"), filepath.Join(out, "dumps")
	for _, d := range []string{files, dumps} {
		if err := os.Mkdir(d, 0o700); err != nil {
			return err
		}
	}
	fr, err := os.OpenRoot(files)
	if err != nil {
		return err
	}
	defer fr.Close()
	dr, err := os.OpenRoot(dumps)
	if err != nil {
		return err
	}
	defer dr.Close()
	var st ExtractStats
	if err := extract(context.Background(), plain, fr, dr, os.Getuid(), os.Getgid(), &st); err != nil {
		return fmt.Errorf("extract: %w", err)
	}
	// Tot het einde lezen: age controleert het laatste stuk pas bij EOF.
	if _, err := io.Copy(io.Discard, plain); err != nil {
		return fmt.Errorf("extract: %w", err)
	}
	res.Files, res.Dirs, res.Symlinks, res.Bytes = st.Files, st.Dirs, st.Symlinks, st.Bytes
	ents, err := os.ReadDir(dumps)
	if err != nil {
		return err
	}
	names := []string{}
	for _, e := range ents {
		if e.Type().IsRegular() && strings.HasSuffix(e.Name(), ".sql") && reDBName.MatchString(strings.TrimSuffix(e.Name(), ".sql")) {
			names = append(names, strings.TrimSuffix(e.Name(), ".sql"))
		}
	}
	sort.Strings(names)
	for _, n := range names {
		res.Databases = append(res.Databases, checkDump(filepath.Join(dumps, n+".sql"), n))
	}
	if loadDB && len(names) > 0 {
		if _, err := exec.LookPath("mariadbd"); err == nil {
			loadDumps(out, dumps, res.Databases, logw)
		}
	}
	return nil
}

// checkDump: begint als een mariadb-dump en eindigt met "-- Dump completed" (een afgebroken dump mist die regel).
func checkDump(path, name string) DatabaseCheck {
	c := DatabaseCheck{Name: name}
	f, err := os.Open(path)
	if err != nil {
		c.Error = err.Error()
		return c
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		c.Error = err.Error()
		return c
	}
	c.Bytes = info.Size()
	head := make([]byte, 1024)
	n, _ := io.ReadFull(f, head)
	head = head[:n]
	tail := make([]byte, 1024)
	off := info.Size() - int64(len(tail))
	if off < 0 {
		off = 0
	}
	m, _ := f.ReadAt(tail, off)
	tail = tail[:m]
	switch {
	case !bytes.Contains(head, []byte("-- MariaDB dump")) && !bytes.Contains(head, []byte("-- MySQL dump")):
		c.Error = "not a mariadb-dump file"
	case !bytes.Contains(tail, []byte("-- Dump completed")):
		c.Error = "dump is incomplete (no \"Dump completed\" line)"
	default:
		c.OK = true
	}
	return c
}

// loadDumps start een tijdelijke MariaDB (alleen een socket, geen netwerk, zonder rechtentabellen) in out/mysql en
// laadt elke geldige dump in een eigen database. Fouten komen bij de database.
func loadDumps(out, dumps string, dbs []DatabaseCheck, logw io.Writer) {
	datadir := filepath.Join(out, "mysql")
	sock := "/tmp/panel-verify.sock"
	fail := func(msg string) {
		for i := range dbs {
			if dbs[i].OK {
				dbs[i].OK, dbs[i].Error = false, msg
			}
		}
	}
	run := func(timeout time.Duration, stdin io.Reader, name string, args ...string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, name, args...)
		cmd.Stdin = stdin
		var buf bytes.Buffer
		cmd.Stdout, cmd.Stderr = &buf, &buf
		err := cmd.Run()
		s := strings.TrimSpace(buf.String())
		if err != nil {
			if len(s) > 300 {
				s = s[len(s)-300:]
			}
			return s, fmt.Errorf("%s: %v: %s", name, err, s)
		}
		return s, nil
	}
	if _, err := run(2*time.Minute, nil, "mariadb-install-db", "--no-defaults", "--datadir="+datadir, "--auth-root-authentication-method=normal", "--skip-test-db"); err != nil {
		fail("temporary MariaDB: " + err.Error())
		return
	}
	srv := exec.Command("mariadbd", "--no-defaults", "--datadir="+datadir, "--socket="+sock, "--skip-networking", "--skip-grant-tables",
		"--innodb-buffer-pool-size=64M", "--pid-file=/tmp/panel-verify.pid", "--log-error=/tmp/panel-verify.err", "--tmpdir=/tmp")
	srv.Stdout, srv.Stderr = logw, logw
	if err := srv.Start(); err != nil {
		fail("temporary MariaDB: " + err.Error())
		return
	}
	defer func() {
		_, _ = run(time.Minute, nil, "mariadb-admin", "--no-defaults", "-S", sock, "shutdown")
		done := make(chan struct{})
		go func() { _ = srv.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(30 * time.Second):
			_ = srv.Process.Kill()
			<-done
		}
	}()
	up := false
	for i := 0; i < 120; i++ {
		if _, err := run(5*time.Second, nil, "mariadb-admin", "--no-defaults", "-S", sock, "ping"); err == nil {
			up = true
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	if !up {
		fail("temporary MariaDB did not start")
		return
	}
	for i := range dbs {
		d := &dbs[i]
		if !d.OK {
			continue
		}
		if _, err := run(time.Minute, nil, "mariadb", "--no-defaults", "-S", sock, "-e", "CREATE DATABASE `"+d.Name+"`"); err != nil {
			d.OK, d.Error = false, err.Error()
			continue
		}
		f, err := os.Open(filepath.Join(dumps, d.Name+".sql"))
		if err != nil {
			d.OK, d.Error = false, err.Error()
			continue
		}
		_, err = run(2*time.Hour, f, "mariadb", "--no-defaults", "-S", sock, d.Name)
		f.Close()
		if err != nil {
			d.OK, d.Error = false, "loading the dump failed: "+err.Error()
			continue
		}
		d.Loaded = true
		n, err := run(time.Minute, nil, "mariadb", "--no-defaults", "-S", sock, "-N", "-B", "-e", "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '"+d.Name+"'")
		if err == nil {
			d.Tables, _ = strconv.Atoi(strings.TrimSpace(n))
		}
	}
}
