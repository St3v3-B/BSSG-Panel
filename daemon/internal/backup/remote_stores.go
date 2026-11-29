package backup

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/hirochachacha/go-smb2"
	"github.com/jlaffaye/ftp"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// Backuplocaties naast S3: SFTP, FTP(S) en SMB. Elk object wordt eerst als <sleutel>.part geschreven en pas na
// een geslaagde upload hernoemd, zodat een afgebroken backup nooit als echte backup op de locatie staat.

const dialTimeout = 20 * time.Second

func hostPort(c S3, def int) string {
	p := c.Port
	if p <= 0 {
		p = def
	}
	return net.JoinHostPort(c.Host, strconv.Itoa(p))
}

// fullPath zet de sleutel onder de basismap (zonder ..: de sleutels zijn al gecontroleerd).
func fullPath(base, key string) string {
	if base == "" {
		return key
	}
	return path.Join(base, key)
}

// ErrHostKeyRequired: SFTP zonder vastgelegde host-sleutel (eerst testen in het panel).
var ErrHostKeyRequired = errors.New("the SFTP host key is not known yet: test the backup location in the panel first")

// ---------- SFTP ----------

type sftpStore struct {
	conn *ssh.Client
	cl   *sftp.Client
	base string
}

// SSHConfig bouwt de client-config; hostKey leeg = alleen voor de test (de gevonden sleutel komt in *seen).
func sshConfig(c S3, seen *ssh.PublicKey) (*ssh.ClientConfig, error) {
	cb := ssh.HostKeyCallback(func(_ string, _ net.Addr, k ssh.PublicKey) error {
		if seen != nil {
			*seen = k
		}
		return nil
	})
	if c.HostKey != "" {
		want, _, _, _, err := ssh.ParseAuthorizedKey([]byte(c.HostKey))
		if err != nil {
			return nil, fmt.Errorf("invalid SFTP host key: %w", err)
		}
		cb = func(_ string, _ net.Addr, k ssh.PublicKey) error {
			if seen != nil {
				*seen = k
			}
			if string(k.Marshal()) != string(want.Marshal()) {
				return fmt.Errorf("SFTP host key changed (now %s): check the server and test the location again", ssh.FingerprintSHA256(k))
			}
			return nil
		}
	} else if seen == nil {
		return nil, ErrHostKeyRequired
	}
	return &ssh.ClientConfig{
		User:            c.Username,
		Auth:            []ssh.AuthMethod{ssh.Password(c.Password)},
		HostKeyCallback: cb,
		Timeout:         dialTimeout,
	}, nil
}

func dialSFTP(c S3, seen *ssh.PublicKey) (*sftpStore, error) {
	cfg, err := sshConfig(c, seen)
	if err != nil {
		return nil, err
	}
	conn, err := ssh.Dial("tcp", hostPort(c, 22), cfg)
	if err != nil {
		return nil, fmt.Errorf("sftp: %w", err)
	}
	cl, err := sftp.NewClient(conn)
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("sftp: %w", err)
	}
	return &sftpStore{conn: conn, cl: cl, base: c.Path}, nil
}

func newSFTPStore(c S3) (store, error) { return dialSFTP(c, nil) }

func (s *sftpStore) put(ctx context.Context, key string, r io.Reader) (int64, error) {
	p := fullPath(s.base, key)
	if err := s.cl.MkdirAll(path.Dir(p)); err != nil {
		return 0, fmt.Errorf("sftp mkdir: %w", err)
	}
	f, err := s.cl.Create(p + ".part")
	if err != nil {
		return 0, fmt.Errorf("sftp create: %w", err)
	}
	n, err := io.Copy(f, ctxReader{ctx, r})
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = s.cl.Remove(p + ".part")
		return n, fmt.Errorf("sftp upload: %w", err)
	}
	_ = s.cl.Remove(p)
	if err := s.cl.Rename(p+".part", p); err != nil {
		return n, fmt.Errorf("sftp rename: %w", err)
	}
	return n, nil
}

func (s *sftpStore) get(_ context.Context, key string) (io.ReadCloser, int64, error) {
	f, err := s.cl.Open(fullPath(s.base, key))
	if err != nil {
		return nil, 0, fmt.Errorf("sftp open: %w", err)
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, 0, err
	}
	return f, st.Size(), nil
}

func (s *sftpStore) remove(_ context.Context, key string) error {
	return s.cl.Remove(fullPath(s.base, key))
}

func (s *sftpStore) Close() error {
	s.cl.Close()
	return s.conn.Close()
}

// ---------- FTP(S) ----------

type ftpStore struct {
	c    *ftp.ServerConn
	base string
}

func newFTPStore(c S3) (store, error) {
	opts := []ftp.DialOption{ftp.DialWithTimeout(dialTimeout)}
	if c.FTPTLS {
		opts = append(opts, ftp.DialWithExplicitTLS(&tls.Config{ServerName: c.Host, MinVersion: tls.VersionTLS12}))
	}
	conn, err := ftp.Dial(hostPort(c, 21), opts...)
	if err != nil {
		return nil, fmt.Errorf("ftp: %w", err)
	}
	if err := conn.Login(c.Username, c.Password); err != nil {
		conn.Quit()
		return nil, fmt.Errorf("ftp login: %w", err)
	}
	return &ftpStore{c: conn, base: c.Path}, nil
}

// mkdirAll maakt elke map van p (bestaande mappen zijn geen fout).
func (s *ftpStore) mkdirAll(p string) {
	cur := ""
	if strings.HasPrefix(p, "/") {
		cur = "/"
	}
	for _, part := range strings.Split(strings.Trim(p, "/"), "/") {
		if part == "" || part == "." {
			continue
		}
		cur = path.Join(cur, part)
		_ = s.c.MakeDir(cur)
	}
}

func (s *ftpStore) put(ctx context.Context, key string, r io.Reader) (int64, error) {
	p := fullPath(s.base, key)
	s.mkdirAll(path.Dir(p))
	cr := &byteCounter{r: ctxReader{ctx, r}}
	if err := s.c.Stor(p+".part", cr); err != nil {
		_ = s.c.Delete(p + ".part")
		return cr.n, fmt.Errorf("ftp upload: %w", err)
	}
	_ = s.c.Delete(p)
	if err := s.c.Rename(p+".part", p); err != nil {
		return cr.n, fmt.Errorf("ftp rename: %w", err)
	}
	return cr.n, nil
}

func (s *ftpStore) get(_ context.Context, key string) (io.ReadCloser, int64, error) {
	p := fullPath(s.base, key)
	size, err := s.c.FileSize(p)
	if err != nil {
		return nil, 0, fmt.Errorf("ftp size: %w", err)
	}
	resp, err := s.c.Retr(p)
	if err != nil {
		return nil, 0, fmt.Errorf("ftp download: %w", err)
	}
	return resp, size, nil
}

func (s *ftpStore) remove(_ context.Context, key string) error {
	return s.c.Delete(fullPath(s.base, key))
}

func (s *ftpStore) Close() error { return s.c.Quit() }

// ---------- SMB ----------

type smbStore struct {
	conn  net.Conn
	sess  *smb2.Session
	share *smb2.Share
	base  string
}

func newSMBStore(c S3) (store, error) {
	conn, err := net.DialTimeout("tcp", hostPort(c, 445), dialTimeout)
	if err != nil {
		return nil, fmt.Errorf("smb: %w", err)
	}
	d := &smb2.Dialer{Initiator: &smb2.NTLMInitiator{User: c.Username, Password: c.Password, Domain: c.Domain}}
	sess, err := d.Dial(conn)
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("smb login: %w", err)
	}
	share, err := sess.Mount(c.Share)
	if err != nil {
		_ = sess.Logoff()
		conn.Close()
		return nil, fmt.Errorf("smb share %q: %w", c.Share, err)
	}
	return &smbStore{conn: conn, sess: sess, share: share, base: strings.Trim(c.Path, "/")}, nil
}

// smbPath: SMB-paden zijn relatief aan de share, met backslashes.
func (s *smbStore) smbPath(key string) string {
	return strings.ReplaceAll(strings.TrimPrefix(fullPath(s.base, key), "/"), "/", `\`)
}

func (s *smbStore) put(ctx context.Context, key string, r io.Reader) (int64, error) {
	p := s.smbPath(key)
	if i := strings.LastIndex(p, `\`); i > 0 {
		if err := s.share.MkdirAll(p[:i], 0o755); err != nil {
			return 0, fmt.Errorf("smb mkdir: %w", err)
		}
	}
	f, err := s.share.Create(p + ".part")
	if err != nil {
		return 0, fmt.Errorf("smb create: %w", err)
	}
	n, err := io.Copy(f, ctxReader{ctx, r})
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = s.share.Remove(p + ".part")
		return n, fmt.Errorf("smb upload: %w", err)
	}
	_ = s.share.Remove(p)
	if err := s.share.Rename(p+".part", p); err != nil {
		return n, fmt.Errorf("smb rename: %w", err)
	}
	return n, nil
}

func (s *smbStore) get(_ context.Context, key string) (io.ReadCloser, int64, error) {
	f, err := s.share.Open(s.smbPath(key))
	if err != nil {
		return nil, 0, fmt.Errorf("smb open: %w", err)
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, 0, err
	}
	return f, st.Size(), nil
}

func (s *smbStore) remove(_ context.Context, key string) error { return s.share.Remove(s.smbPath(key)) }

func (s *smbStore) Close() error {
	_ = s.share.Umount()
	_ = s.sess.Logoff()
	return s.conn.Close()
}

// ---------- hulpjes ----------

// ctxReader stopt met lezen zodra ctx klaar is (annuleren van een backup).
type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c ctxReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}

type byteCounter struct {
	r io.Reader
	n int64
}

func (c *byteCounter) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// TestResult is het antwoord van een locatietest.
type TestResult struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
	// HostKey: de host-sleutel van een SFTP-server (authorized_keys-formaat) en zijn vingerafdruk.
	HostKey            string `json:"host_key,omitempty"`
	HostKeyFingerprint string `json:"host_key_fingerprint,omitempty"`
	// ObjectLock: object lock staat op de bucket aan (alleen gezet als de locatie het vraagt).
	ObjectLock bool `json:"object_lock,omitempty"`
}

// TestLocation schrijft een klein object, leest het terug en verwijdert het. Voor SFTP zonder vastgelegde
// host-sleutel wordt de gevonden sleutel teruggegeven (het panel legt hem vast: trust on first use).
func TestLocation(ctx context.Context, c S3) TestResult {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	var st store
	var seen ssh.PublicKey
	var err error
	if c.Kind == "sftp" {
		var s *sftpStore
		s, err = dialSFTP(c, &seen)
		if s != nil {
			st = s
		}
	} else {
		st, err = newStore(c)
	}
	res := TestResult{}
	if seen != nil {
		res.HostKey = strings.TrimSpace(string(ssh.MarshalAuthorizedKey(seen)))
		res.HostKeyFingerprint = ssh.FingerprintSHA256(seen)
	}
	if err != nil {
		res.Error = scrub(err.Error(), c, nil)
		return res
	}
	defer st.Close()
	if o, ok := st.(*objectStore); ok && c.ObjectLock != nil {
		if err := o.checkObjectLock(ctx); err != nil {
			res.Error = scrub(err.Error(), c, nil)
			return res
		}
		res.ObjectLock = true
		// Testobject zonder eigen retentie, en daarna die ene versie weg (een gewone delete laat in een
		// bucket met versiebeheer de versie staan). Een standaardretentie op de bucket kan dat weigeren: dan
		// blijft het kleine testobject staan tot die verloopt.
		if err := o.testVersioned(ctx); err != nil {
			res.Error = scrub(err.Error(), c, nil)
			return res
		}
		res.OK = true
		return res
	}
	key := ".panel-test/" + strconv.FormatInt(time.Now().UnixNano(), 36)
	body := "panel backup location test"
	if _, err := st.put(ctx, key, strings.NewReader(body)); err != nil {
		res.Error = scrub(err.Error(), c, nil)
		return res
	}
	rc, _, err := st.get(ctx, key)
	if err == nil {
		b, rerr := io.ReadAll(io.LimitReader(rc, 1024))
		rc.Close()
		if rerr != nil || string(b) != body {
			err = errors.New("read back a different test object")
		}
	}
	_ = st.remove(ctx, key)
	if err != nil {
		res.Error = scrub(err.Error(), c, nil)
		return res
	}
	res.OK = true
	return res
}

// RemoveObject verwijdert een backup op de locatie (voor het panel bij niet-S3-locaties).
func RemoveObject(ctx context.Context, c S3, key string) error {
	if !reSafe2.MatchString(key) || strings.Contains(key, "..") {
		return errors.New("invalid key")
	}
	st, err := newStore(c)
	if err != nil {
		return err
	}
	defer st.Close()
	return st.remove(ctx, key)
}

// OpenObject opent een backup om te downloaden (voor het panel bij niet-S3-locaties); Close sluit ook de verbinding.
func OpenObject(ctx context.Context, c S3, key string) (io.ReadCloser, int64, error) {
	if !reSafe2.MatchString(key) || strings.Contains(key, "..") {
		return nil, 0, errors.New("invalid key")
	}
	st, err := newStore(c)
	if err != nil {
		return nil, 0, err
	}
	rc, n, err := st.get(ctx, key)
	if err != nil {
		st.Close()
		return nil, 0, err
	}
	return struct {
		io.Reader
		io.Closer
	}{rc, closeBoth{rc, st}}, n, nil
}

// OpenPlainObject opent een backup en geeft de onversleutelde tar.zst-stroom (zie Plain). De authenticatie van age
// wordt bij het lezen gecontroleerd: een gewijzigd of afgekapt object geeft een leesfout, nooit stil foute data.
func OpenPlainObject(ctx context.Context, c S3, key, identity string, wantEncrypted bool) (io.ReadCloser, error) {
	rc, _, err := OpenObject(ctx, c, key)
	if err != nil {
		return nil, err
	}
	plain, err := Plain(rc, identity, wantEncrypted)
	if err != nil {
		rc.Close()
		return nil, err
	}
	return struct {
		io.Reader
		io.Closer
	}{plain, rc}, nil
}

// CheckedObject is een geopend backupobject waarvan lengte, SHA-256 en MD5 tijdens het lezen worden bijgehouden. Klopt
// er iets niet, dan geeft Read (van de ruwe stroom aan het eind) of Finish een fout in plaats van EOF.
type CheckedObject struct {
	io.Reader
	raw    *checkedReader
	closer io.Closer
}

// Close sluit het object en de verbinding.
func (c *CheckedObject) Close() error { return c.closer.Close() }

// Finish leest wat er van het object nog over is en geeft de uitslag van de controle (nil = alles klopt).
func (c *CheckedObject) Finish() error { return c.raw.finish() }

// OpenObjectChecked opent een backup om te downloaden, met controle van lengte, SHA-256 (wantSHA leeg = geen controle)
// en MD5 (leeg = niet, oude backups). Met decrypt geeft Read de onversleutelde tar.zst (zie Plain); de checksums gaan
// altijd over de bytes zoals ze op de locatie staan.
func OpenObjectChecked(ctx context.Context, c S3, key, wantSHA, wantMD5 string, decrypt bool, identity string, wantEncrypted bool) (*CheckedObject, int64, error) {
	if (wantSHA != "" && !reSHA.MatchString(wantSHA)) || !ValidMD5(wantMD5) {
		return nil, 0, fmt.Errorf("%w: checksum", ErrInvalid)
	}
	rc, size, err := OpenObject(ctx, c, key)
	if err != nil {
		return nil, 0, err
	}
	want := size
	if size <= 0 {
		want = -1
	}
	cr := &checkedReader{r: rc, sums: NewChecksums(), sha: wantSHA, md5: wantMD5, size: want}
	obj := &CheckedObject{Reader: cr, raw: cr, closer: rc}
	if decrypt {
		plain, err := Plain(cr, identity, wantEncrypted)
		if err != nil {
			rc.Close()
			return nil, 0, err
		}
		obj.Reader = plain
		size = 0 // ontsleuteld: lengte vooraf onbekend
	}
	return obj, size, nil
}

type closeBoth struct {
	a io.Closer
	b io.Closer
}

func (c closeBoth) Close() error {
	err := c.a.Close()
	if e := c.b.Close(); err == nil {
		err = e
	}
	return err
}

// Scrub haalt de geheimen van de locatie uit een foutmelding.
func Scrub(msg string, c S3) string { return scrub(msg, c, nil) }
