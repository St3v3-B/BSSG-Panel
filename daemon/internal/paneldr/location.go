package paneldr

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"

	"panel/daemon/internal/backup"
)

// Locatie van een panelbackup voor de herstel-CLI (deploy/panel-restore.sh --from). Geheimen komen nooit in de URL maar
// uit de omgeving, zodat ze niet in `ps` of de shellgeschiedenis staan:
//
//	/pad/naar/panel-backup-….tar.zst.age      lokaal bestand
//	https://…                                 bv. een presigned S3-URL (het panel toont er een bij elke backup)
//	s3://<bucket>/<sleutel>                   DR_S3_ENDPOINT (verplicht), DR_S3_REGION, DR_S3_ACCESS_KEY, DR_S3_SECRET_KEY,
//	                                          DR_S3_PATH_STYLE (1 = path-style, standaard 1)
//	sftp://<gebruiker>@<host>[:poort]/<pad>   DR_PASSWORD, DR_SFTP_HOST_KEY (authorized_keys-regel) of DR_SFTP_INSECURE=1
//	ftp://… en ftps://…                       DR_PASSWORD (ftps = expliciete TLS)
//	smb://[<domein>;]<gebruiker>@<host>[:poort]/<share>/<pad>   DR_PASSWORD

// Location is een geparste --from/--to.
type Location struct {
	Local string    // lokaal pad (dan is de rest leeg)
	HTTP  string    // http(s)-URL
	Store backup.S3 // anders: een backuplocatie
	Key   string    // objectsleutel binnen de locatie
}

// Env leest een variabele (tests geven een map).
type Env func(string) string

// ParseLocation leest een --from/--to.
func ParseLocation(raw string, env Env) (Location, error) {
	if env == nil {
		env = os.Getenv
	}
	if !strings.Contains(raw, "://") {
		if raw == "" {
			return Location{}, errors.New("no location given")
		}
		return Location{Local: raw}, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return Location{}, fmt.Errorf("invalid location URL")
	}
	if u.User != nil {
		if _, has := u.User.Password(); has {
			return Location{}, errors.New("do not put the password in the URL: set DR_PASSWORD (or DR_S3_SECRET_KEY)")
		}
	}
	switch u.Scheme {
	case "http", "https":
		return Location{HTTP: raw}, nil
	case "s3":
		ep := env("DR_S3_ENDPOINT")
		if ep == "" {
			return Location{}, errors.New("s3:// needs DR_S3_ENDPOINT (e.g. https://s3.example.com)")
		}
		key := strings.TrimPrefix(u.Path, "/")
		region := env("DR_S3_REGION")
		if region == "" {
			region = "us-east-1"
		}
		return Location{Key: key, Store: backup.S3{Kind: "s3", Endpoint: ep, Bucket: u.Host, Region: region,
			AccessKey: env("DR_S3_ACCESS_KEY"), SecretKey: env("DR_S3_SECRET_KEY"), PathStyle: env("DR_S3_PATH_STYLE") != "0"}}, nil
	case "sftp", "ftp", "ftps", "smb":
	default:
		return Location{}, fmt.Errorf("unknown location type %q (use a path, https://, s3://, sftp://, ftp://, ftps:// or smb://)", u.Scheme)
	}
	if u.User == nil || u.User.Username() == "" {
		return Location{}, fmt.Errorf("%s:// needs a user name: %s://user@host/…", u.Scheme, u.Scheme)
	}
	port := 0
	if p := u.Port(); p != "" {
		if port, err = strconv.Atoi(p); err != nil || port < 1 || port > 65535 {
			return Location{}, errors.New("invalid port")
		}
	}
	c := backup.S3{Host: u.Hostname(), Port: port, Username: u.User.Username(), Password: env("DR_PASSWORD")}
	p := strings.TrimPrefix(u.Path, "/")
	switch u.Scheme {
	case "sftp":
		c.Kind = "sftp"
		c.HostKey = strings.TrimSpace(env("DR_SFTP_HOST_KEY"))
		if c.HostKey == "" && env("DR_SFTP_INSECURE") != "1" {
			return Location{}, errors.New("sftp:// needs DR_SFTP_HOST_KEY (the server's host key, e.g. from `ssh-keyscan host`) or DR_SFTP_INSECURE=1")
		}
	case "ftp", "ftps":
		c.Kind = "ftp"
		c.FTPTLS = u.Scheme == "ftps"
	case "smb":
		c.Kind = "smb"
		if dom, user, ok := strings.Cut(c.Username, ";"); ok {
			c.Domain, c.Username = dom, user
		}
		share, rest, _ := strings.Cut(p, "/")
		c.Share, p = share, rest
	}
	// Absolute paden blijven absoluut (SFTP/FTP: `//pad` in de URL); de sleutel is het laatste deel.
	if strings.HasPrefix(u.Path, "//") && c.Kind != "smb" {
		p = "/" + strings.TrimLeft(p, "/")
	}
	dir, key := path.Split(p)
	if key == "" {
		return Location{}, errors.New("the location must name the backup file, not a folder")
	}
	c.Path = strings.TrimSuffix(dir, "/")
	if !c.Valid() {
		return Location{}, errors.New("incomplete location")
	}
	return Location{Store: c, Key: key}, nil
}

// open opent key op de locatie. SFTP zonder host-sleutel: alleen met DR_SFTP_INSECURE=1 (zie scanHostKey).
func (l Location) open(ctx context.Context, key string) (io.ReadCloser, int64, error) {
	switch {
	case l.Local != "":
		f, err := os.Open(l.Local)
		if err != nil {
			return nil, 0, err
		}
		st, err := f.Stat()
		if err != nil {
			f.Close()
			return nil, 0, err
		}
		return f, st.Size(), nil
	case l.HTTP != "":
		u := l.HTTP
		if key != l.Key {
			// sidecar naast een presigned URL bestaat niet (andere handtekening)
			return nil, 0, os.ErrNotExist
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return nil, 0, err
		}
		res, err := (&http.Client{Timeout: 0}).Do(req)
		if err != nil {
			return nil, 0, err
		}
		if res.StatusCode != http.StatusOK {
			res.Body.Close()
			return nil, 0, fmt.Errorf("download: HTTP %d", res.StatusCode)
		}
		return res.Body, res.ContentLength, nil
	}
	c := l.Store
	if c.Kind == "sftp" && c.HostKey == "" {
		k, err := scanHostKey(c)
		if err != nil {
			return nil, 0, err
		}
		c.HostKey = k
	}
	if !backup.ValidKey(key) {
		return nil, 0, errors.New("invalid object name (allowed: A-Z a-z 0-9 _ . / = + -)")
	}
	return backup.OpenObject(ctx, c, key)
}

// scanHostKey: alleen met DR_SFTP_INSECURE=1. De test van een locatie geeft de host-sleutel terug.
func scanHostKey(c backup.S3) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	r := backup.TestLocation(ctx, c)
	if r.HostKey == "" {
		if r.Error != "" {
			return "", errors.New(r.Error)
		}
		return "", errors.New("could not read the SFTP host key")
	}
	fmt.Fprintf(os.Stderr, "warning: DR_SFTP_INSECURE=1, trusting SFTP host key %s\n", r.HostKey)
	return r.HostKey, nil
}

// Sidecars zijn de checksums uit de bestanden naast een panelbackup (leeg als een bestand er niet is).
type Sidecars struct {
	SHA256 string // uit <archief>.sha256
	MD5    string // uit <archief>.md5 (oudere panelbackups hebben er geen)
}

// Fetch haalt het archief (en, als die er zijn, de .sha256 en .md5 ernaast) naar out en geeft de checksums uit die
// bestanden.
func Fetch(ctx context.Context, l Location, out string) (Sidecars, error) {
	var sc Sidecars
	key := l.Key
	rc, _, err := l.open(ctx, key)
	if err != nil {
		return sc, fmt.Errorf("download: %w", err)
	}
	if err := writeFile(out, rc); err != nil {
		return sc, err
	}
	if l.HTTP != "" {
		return sc, nil
	}
	read := func(ext string, n int) string {
		var r io.ReadCloser
		if l.Local != "" {
			r, _, err = Location{Local: l.Local + ext}.open(ctx, "")
		} else {
			r, _, err = l.open(ctx, key+ext)
		}
		if err != nil {
			return ""
		}
		return readSidecar(r, n)
	}
	sc.SHA256, sc.MD5 = read(".sha256", 64), read(".md5", 32)
	return sc, nil
}

// Put uploadt een lokaal archief en zijn checksums (.sha256 en .md5, als gegeven) naar l.
func Put(ctx context.Context, l Location, in, sha, md5 string) error {
	if l.Local != "" || l.HTTP != "" {
		return errors.New("put: only to a backup location (s3://, sftp://, ftp://, ftps://, smb://)")
	}
	f, err := os.Open(in)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := backup.PutObject(ctx, l.Store, l.Key, f); err != nil {
		return fmt.Errorf("upload: %s", backup.Scrub(err.Error(), l.Store))
	}
	for ext, sum := range map[string]string{".sha256": sha, ".md5": md5} {
		if sum == "" {
			continue
		}
		if _, err := backup.PutObject(ctx, l.Store, l.Key+ext, strings.NewReader(sidecarLine(sum, l.Key))); err != nil {
			return fmt.Errorf("upload checksum: %s", backup.Scrub(err.Error(), l.Store))
		}
	}
	return nil
}

// readSidecar leest de eerste hexwaarde van n tekens uit een sha256sum-/md5sum-bestand.
func readSidecar(r io.ReadCloser, n int) string {
	defer r.Close()
	b, _ := io.ReadAll(io.LimitReader(r, 4096))
	f := strings.Fields(string(b))
	if len(f) == 0 || len(f[0]) != n {
		return ""
	}
	for _, c := range strings.ToLower(f[0]) {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return ""
		}
	}
	return strings.ToLower(f[0])
}

func writeFile(out string, rc io.ReadCloser) error {
	defer rc.Close()
	tmp := out + ".part"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, rc); err != nil {
		f.Close()
		os.Remove(tmp)
		return fmt.Errorf("download: %w", err)
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, out)
}
