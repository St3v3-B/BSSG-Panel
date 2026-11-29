// Package backup maakt en herstelt backups: tar.zst van de serverdata, gestreamd naar
// S3 met een SHA-256 tijdens het streamen, plus database-dumps (zie docs/ontwerp.md).
package backup

import (
	"context"
	"fmt"
	"io"
	"net/url"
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
}

// IsS3 is waar voor een S3-locatie (ook zonder kind, zoals oude panels sturen).
func (c S3) IsS3() bool { return c.Kind == "" || c.Kind == "s3" }

// Valid controleert of de verplichte velden er zijn.
func (c S3) Valid() bool {
	switch c.Kind {
	case "", "s3":
		return c.Endpoint != "" && c.Bucket != ""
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
}

func newS3Store(c S3) (*objectStore, error) {
	cl, err := c.client()
	if err != nil {
		return nil, err
	}
	return &objectStore{cl: cl, bucket: c.Bucket}, nil
}

// put streamt r als multipart-upload (lengte onbekend).
func (o *objectStore) put(ctx context.Context, key string, r io.Reader) (int64, error) {
	info, err := o.cl.PutObject(ctx, o.bucket, key, r, -1, minio.PutObjectOptions{
		PartSize:    partSize,
		NumThreads:  1,
		ContentType: "application/zstd",
	})
	if err != nil {
		return 0, err
	}
	return info.Size, nil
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
