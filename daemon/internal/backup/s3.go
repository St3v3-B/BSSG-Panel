// Package backup maakt en herstelt backups: tar.zst van de serverdata, gestreamd naar
// S3 met een SHA-256 tijdens het streamen, plus database-dumps (zie docs/ontwerp.md).
package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// S3 is S3Credentials uit openapi.yaml: de backuplocatie (S3, SFTP, FTP of SMB). De waarden leven alleen
// zolang het verzoek loopt.
type S3 struct {
	// Kind: s3 (standaard), sftp, ftp of smb.
	Kind      string `json:"kind,omitempty"`
	Endpoint  string `json:"endpoint"`
	Bucket    string `json:"bucket"`
	Region    string `json:"region"`
	AccessKey string `json:"access_key"`
	SecretKey string `json:"secret_key"`
	PathStyle bool   `json:"path_style"`
	// SFTP, FTP en SMB.
	Host     string `json:"host,omitempty"`
	Port     int    `json:"port,omitempty"`
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
	// Path: basismap op de server (SFTP/FTP: absoluut of relatief aan de login-map; SMB: binnen de share).
	Path string `json:"path,omitempty"`
	// SMB: share en (optioneel) domein.
	Share  string `json:"share,omitempty"`
	Domain string `json:"domain,omitempty"`
	// FTP: expliciete TLS (AUTH TLS, FTPS).
	FTPTLS bool `json:"ftp_tls,omitempty"`
	// SFTP: verwachte host-sleutel (authorized_keys-formaat). Verplicht voor backups; de test geeft hem terug.
	HostKey string `json:"host_key,omitempty"`
	// ObjectLock (alleen S3): nieuwe objecten krijgen deze retentie (WORM); de test controleert dat object lock op
	// de bucket aan staat.
	ObjectLock *ObjectLock `json:"object_lock,omitempty"`
}

// ObjectLock is de retentie waarmee een backup geüpload wordt (S3 Object Lock).
type ObjectLock struct {
	// Mode: GOVERNANCE of COMPLIANCE.
	Mode string `json:"mode"`
	// RetainUntil: tot wanneer het object niet verwijderd of overschreven kan worden.
	RetainUntil time.Time `json:"retain_until"`
}

// Valid controleert modus en datum.
func (l *ObjectLock) Valid() bool {
	return l != nil && (l.Mode == "GOVERNANCE" || l.Mode == "COMPLIANCE") && l.RetainUntil.After(time.Now().Add(-time.Minute))
}

// IsS3 is waar voor een S3-locatie (ook zonder kind, zoals oude panels sturen).
func (c S3) IsS3() bool { return c.Kind == "" || c.Kind == "s3" }

// Valid controleert of de verplichte velden er zijn.
func (c S3) Valid() bool {
	switch c.Kind {
	case "", "s3":
		return c.Endpoint != "" && c.Bucket != "" && (c.ObjectLock == nil || c.ObjectLock.Valid())
	case "sftp", "ftp":
		return c.Host != "" && c.Username != ""
	case "smb":
		return c.Host != "" && c.Share != "" && c.Username != ""
	}
	return false
}

// String laat de geheimen nooit in logs terechtkomen.
func (S3) String() string   { return "S3{…}" }
func (S3) GoString() string { return "S3{…}" }

// partSize is de grootte van een multipart-deel (geheugengebruik = één deel).
const partSize = 16 << 20

func (c S3) client() (*minio.Client, error) {
	ep := c.Endpoint
	secure := true
	if !strings.Contains(ep, "://") {
		ep = "https://" + ep
	}
	u, err := url.Parse(ep)
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("invalid S3 endpoint")
	}
	secure = u.Scheme == "https"
	lookup := minio.BucketLookupDNS
	if c.PathStyle {
		lookup = minio.BucketLookupPath
	}
	return minio.New(u.Host, &minio.Options{
		Creds:        credentials.NewStaticV4(c.AccessKey, c.SecretKey, ""),
		Secure:       secure,
		Region:       c.Region,
		BucketLookup: lookup,
	})
}

// store is een backuplocatie: een object streamen, lezen en verwijderen onder een sleutel (pad met /).
type store interface {
	put(ctx context.Context, key string, r io.Reader) (int64, error)
	get(ctx context.Context, key string) (io.ReadCloser, int64, error)
	remove(ctx context.Context, key string) error
	Close() error
}

// newStore opent de locatie van c.
func newStore(c S3) (store, error) {
	switch c.Kind {
	case "", "s3":
		return newS3Store(c)
	case "sftp":
		return newSFTPStore(c)
	case "ftp":
		return newFTPStore(c)
	case "smb":
		return newSMBStore(c)
	}
	return nil, fmt.Errorf("unknown backup location type %q", c.Kind)
}

// objectStore is de S3-locatie.
type objectStore struct {
	cl     *minio.Client
	bucket string
	lock   *ObjectLock
	// versions: versie-id per sleutel van de laatste put (bucket met versiebeheer), voor setMD5.
	versions map[string]string
}

func newS3Store(c S3) (*objectStore, error) {
	cl, err := c.client()
	if err != nil {
		return nil, err
	}
	return &objectStore{cl: cl, bucket: c.Bucket, lock: c.ObjectLock}, nil
}

// put streamt r als multipart-upload (lengte onbekend).
func (o *objectStore) put(ctx context.Context, key string, r io.Reader) (int64, error) {
	opts := minio.PutObjectOptions{
		PartSize:    partSize,
		NumThreads:  1,
		ContentType: "application/octet-stream",
	}
	if o.lock != nil {
		// Een bucket met object lock eist een checksum per deel (Content-MD5 kan elke S3-dienst).
		opts.Mode = minio.RetentionMode(o.lock.Mode)
		opts.RetainUntilDate = o.lock.RetainUntil.UTC()
		opts.SendContentMd5 = true
	}
	info, err := o.cl.PutObject(ctx, o.bucket, key, r, -1, opts)
	if err != nil {
		return 0, err
	}
	if info.VersionID != "" {
		if o.versions == nil {
			o.versions = map[string]string{}
		}
		o.versions[key] = info.VersionID
	}
	return info.Size, nil
}

// MD5Meta is de user-metadata met de MD5 van het object (`x-amz-meta-md5`).
const MD5Meta = "md5"

// setMD5 zet de MD5 als user-metadata (`x-amz-meta-md5`) op een net geüpload object. Bij een stroom van onbekende
// lengte is de MD5 pas bekend na de upload, dus kopieert S3 het object op zichzelf met nieuwe metadata (server-side,
// geen download; > 5 GiB als multipart-copy). In een bucket met versiebeheer gaat daarna de oude versie weg. Op een
// bucket met object lock niet: de eerste versie is dan vergrendeld en zou dubbel ruimte innemen.
func (o *objectStore) setMD5(ctx context.Context, key, md5 string) error {
	if o.lock != nil || !reMD5.MatchString(md5) {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	src := minio.CopySrcOptions{Bucket: o.bucket, Object: key, VersionID: o.versions[key]}
	dst := minio.CopyDestOptions{Bucket: o.bucket, Object: key, ReplaceMetadata: true, UserMetadata: map[string]string{MD5Meta: md5}, ContentType: "application/octet-stream"}
	if _, err := o.cl.ComposeObject(ctx, dst, src); err != nil {
		return err
	}
	if v := o.versions[key]; v != "" {
		// De nieuwe versie (met metadata) is de huidige; de oude zonder metadata is dezelfde inhoud.
		_ = o.cl.RemoveObject(ctx, o.bucket, key, minio.RemoveObjectOptions{VersionID: v})
	}
	return nil
}

// get opent een object en geeft ook de grootte.
func (o *objectStore) get(ctx context.Context, key string) (io.ReadCloser, int64, error) {
	obj, err := o.cl.GetObject(ctx, o.bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, 0, err
	}
	st, err := obj.Stat()
	if err != nil {
		obj.Close()
		return nil, 0, err
	}
	return obj, st.Size, nil
}

func (o *objectStore) remove(ctx context.Context, key string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return o.cl.RemoveObject(ctx, o.bucket, key, minio.RemoveObjectOptions{})
}

func (o *objectStore) Close() error { return nil }

// ErrObjectLockOff: de locatie wil object lock, maar de bucket heeft het niet aan.
var ErrObjectLockOff = errors.New("object lock is not enabled on this bucket (it can only be turned on when the bucket is created)")

// checkObjectLock controleert dat object lock op de bucket aan staat.
func (o *objectStore) checkObjectLock(ctx context.Context) error {
	st, _, _, _, err := o.cl.GetObjectLockConfig(ctx, o.bucket)
	if err != nil {
		if minio.ToErrorResponse(err).Code == "ObjectLockConfigurationNotFoundError" {
			return ErrObjectLockOff
		}
		return fmt.Errorf("object lock: %w", err)
	}
	if st != "Enabled" {
		return ErrObjectLockOff
	}
	return nil
}

// testVersioned schrijft, leest en verwijdert (op versie) een testobject in een bucket met object lock.
func (o *objectStore) testVersioned(ctx context.Context) error {
	key := ".panel-test/" + strconv.FormatInt(time.Now().UnixNano(), 36)
	body := "panel backup location test"
	info, err := o.cl.PutObject(ctx, o.bucket, key, strings.NewReader(body), int64(len(body)), minio.PutObjectOptions{SendContentMd5: true})
	if err != nil {
		return err
	}
	obj, err := o.cl.GetObject(ctx, o.bucket, key, minio.GetObjectOptions{VersionID: info.VersionID})
	if err == nil {
		b, rerr := io.ReadAll(io.LimitReader(obj, 1024))
		obj.Close()
		if rerr != nil || string(b) != body {
			err = errors.New("read back a different test object")
		}
	}
	_ = o.cl.RemoveObject(ctx, o.bucket, key, minio.RemoveObjectOptions{VersionID: info.VersionID})
	return err
}
