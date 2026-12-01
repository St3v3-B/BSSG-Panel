package backup

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"

	"github.com/klauspost/compress/zstd"
)

// ValidKey: een objectsleutel zoals serverbackups die gebruiken (geen "..", alleen veilige tekens).
func ValidKey(key string) bool { return reSafe2.MatchString(key) && !strings.Contains(key, "..") }

// PutObject uploadt r naar de locatie onder key: S3 met multipart (een object bestaat pas na de laatste stap), SFTP,
// FTP en SMB via `<key>.part` en hernoemen. Na een fout is er geen (half) object onder key. Voor andere pakketten
// (mailbackups); serverbackups gebruiken runBackup. Bij annuleren (ctx) keert hij meteen terug, ook als de locatie niet
// antwoordt (zie putStream); de aanroeper sluit r daarna.
func PutObject(ctx context.Context, c S3, key string, r io.Reader) (int64, error) {
	if !ValidKey(key) {
		return 0, errors.New("invalid key")
	}
	st, err := newStore(c)
	if err != nil {
		return 0, err
	}
	n, err, handedOff := putStream(ctx, locationID(c), st, key, r)
	if !handedOff {
		st.Close()
	}
	return n, err
}

// PutObjectSums is PutObject met SHA-256 en MD5 over de bytes zoals ze geüpload zijn (in dezelfde pass). Op S3 komt de
// MD5 daarna als user-metadata `x-amz-meta-md5` bij het object (zie setMD5; een fout daarin laat de upload staan).
func PutObjectSums(ctx context.Context, c S3, key string, r io.Reader) (Sums, error) {
	if !ValidKey(key) {
		return Sums{}, errors.New("invalid key")
	}
	st, err := newStore(c)
	if err != nil {
		return Sums{}, err
	}
	cs := NewChecksums()
	n, err, handedOff := putStream(ctx, locationID(c), st, key, io.TeeReader(r, cs))
	if handedOff {
		return Sums{}, err
	}
	defer st.Close()
	if err != nil {
		return Sums{Size: n}, err
	}
	sums := Sums{Size: n, SHA256: cs.SHA256(), MD5: cs.MD5()}
	annotateMD5(ctx, st, key, sums.MD5)
	return sums, nil
}

// annotateMD5 zet de MD5 als metadata op het object waar de opslag dat kan (S3); best effort.
func annotateMD5(ctx context.Context, st store, key, md5 string) {
	o, ok := st.(*objectStore)
	if !ok {
		return
	}
	if err := o.setMD5(ctx, key, md5); err != nil {
		slog.Default().Warn("backup: setting x-amz-meta-md5 failed (the backup itself is fine)", "key", key, "err", err)
	}
}

// NewZstdWriter en NewZstdReader: dezelfde compressie als serverbackups (tar.zst).
func NewZstdWriter(w io.Writer) (io.WriteCloser, error) {
	return zstd.NewWriter(w, zstd.WithEncoderConcurrency(2))
}

// NewZstdReader pakt een zstd-stroom uit (max. 128 MiB venster, zoals de standaard van de encoder ruim aankan).
func NewZstdReader(r io.Reader) (io.ReadCloser, error) {
	d, err := zstd.NewReader(r, zstd.WithDecoderMaxWindow(128<<20), zstd.WithDecoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	return d.IOReadCloser(), nil
}
