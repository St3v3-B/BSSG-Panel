package backup

// Checksums van backupobjecten (docs/backups.md, "Checksums").
//
// SHA-256 is de primaire integriteitscontrole. MD5 wordt in dezelfde pass over precies dezelfde bytes berekend (het
// object zoals het op de locatie staat; bij versleuteling dus de versleutelde bytes) als extra controle voor tools en
// opslag die MD5 kennen (`md5sum`, de ETag van S3 bij enkelvoudige uploads, NAS-software). Oude backups hebben geen
// MD5: dan wordt alleen de SHA-256 gecontroleerd.

import (
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"regexp"
	"strings"
)

var reMD5 = regexp.MustCompile(`^[a-f0-9]{32}$`)

// ValidMD5 meldt of s een MD5 in kleine hex is ("" mag: oude backups hebben er geen).
func ValidMD5(s string) bool { return s == "" || reMD5.MatchString(s) }

// ErrChecksum: de SHA-256 of de MD5 van het object klopt niet.
var ErrChecksum = errors.New("checksum mismatch: the backup is corrupt or was changed")

// Checksums berekent SHA-256 en MD5 in één pass (io.Writer) en telt de bytes.
type Checksums struct {
	sha hash.Hash
	md5 hash.Hash
	n   int64
}

// NewChecksums maakt een lege Checksums.
func NewChecksums() *Checksums { return &Checksums{sha: sha256.New(), md5: md5.New()} }

// Write schrijft p naar beide hashes.
func (c *Checksums) Write(p []byte) (int, error) {
	c.sha.Write(p)
	c.md5.Write(p)
	c.n += int64(len(p))
	return len(p), nil
}

// SHA256 is de SHA-256 in hex.
func (c *Checksums) SHA256() string { return hex.EncodeToString(c.sha.Sum(nil)) }

// MD5 is de MD5 in hex.
func (c *Checksums) MD5() string { return hex.EncodeToString(c.md5.Sum(nil)) }

// Size is het aantal geschreven bytes.
func (c *Checksums) Size() int64 { return c.n }

// Verify vergelijkt met de verwachte waarden. wantMD5 leeg = alleen SHA-256 (oude backups). De melding noemt welke
// van de twee niet klopt, en de waarden zelf (die zijn niet geheim).
func (c *Checksums) Verify(wantSHA, wantMD5 string) error {
	if got := c.SHA256(); got != strings.ToLower(wantSHA) {
		return fmt.Errorf("%w (SHA-256 is %s, expected %s)", ErrChecksum, got, strings.ToLower(wantSHA))
	}
	if wantMD5 != "" {
		if got := c.MD5(); got != strings.ToLower(wantMD5) {
			return fmt.Errorf("%w (MD5 is %s, expected %s)", ErrChecksum, got, strings.ToLower(wantMD5))
		}
	}
	return nil
}

// Sums is het resultaat van een upload: grootte, SHA-256 en MD5 van het object zoals het geschreven is.
type Sums struct {
	Size   int64
	SHA256 string
	MD5    string
}

// checkedReader controleert lengte, SHA-256 en (als bekend) MD5 zodra de onderliggende stroom op is: in plaats van
// io.EOF komt dan een fout als iets niet klopt. Zo krijgt wie de stroom doorgeeft (download) nooit stil foute data.
type checkedReader struct {
	r        io.Reader
	sums     *Checksums
	sha, md5 string
	size     int64 // -1 = onbekend
	err      error
}

func (c *checkedReader) Read(p []byte) (int, error) {
	if c.err != nil {
		return 0, c.err
	}
	n, err := c.r.Read(p)
	if n > 0 {
		c.sums.Write(p[:n])
	}
	if errors.Is(err, io.EOF) {
		if c.size >= 0 && c.sums.Size() != c.size {
			c.err = fmt.Errorf("download incomplete: %d of %d bytes", c.sums.Size(), c.size)
		} else if c.sha != "" {
			c.err = c.sums.Verify(c.sha, c.md5)
		}
		if c.err != nil {
			return n, c.err
		}
	}
	return n, err
}

// finish leest de rest van de stroom (age leest soms niet tot EOF) en geeft het resultaat van de controle.
func (c *checkedReader) finish() error {
	_, err := io.Copy(io.Discard, c)
	return err
}
