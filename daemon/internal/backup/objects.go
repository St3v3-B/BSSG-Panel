package backup

import (
	"context"
	"errors"
	"io"
	"strings"

	"github.com/klauspost/compress/zstd"
)

// ValidKey: een objectsleutel zoals serverbackups die gebruiken (geen "..", alleen veilige tekens).
func ValidKey(key string) bool { return reSafe2.MatchString(key) && !strings.Contains(key, "..") }

// PutObject uploadt r naar de locatie onder key: S3 met multipart (een object bestaat pas na de laatste stap), SFTP,
// FTP en SMB via `<key>.part` en hernoemen. Na een fout is er geen (half) object onder key. Voor andere pakketten
// (mailbackups); serverbackups gebruiken runBackup.
func PutObject(ctx context.Context, c S3, key string, r io.Reader) (int64, error) {
	if !ValidKey(key) {
		return 0, errors.New("invalid key")
	}
	st, err := newStore(c)
	if err != nil {
		return 0, err
	}
	defer st.Close()
	n, err := st.put(ctx, key, r)
	if err != nil {
		_ = st.remove(context.Background(), key)
		return n, err
	}
	return n, nil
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
