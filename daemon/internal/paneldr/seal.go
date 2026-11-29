// Package paneldr maakt en opent panelbackups (disaster recovery, docs/disaster-recovery.md): één archief met alles om
// het panel op een nieuwe machine terug te zetten, altijd versleuteld met de herstelsleutel van de admin.
//
// Formaat van een panelbackup: age( zstd( tar ) ), bestandsnaam `panel-backup-<tijd>.tar.zst.age`, met ernaast
// `<naam>.sha256` en `<naam>.md5` (SHA-256 en MD5 van het versleutelde object, in het formaat van sha256sum/md5sum). De tar maakt deploy/panel-backup.sh (manifest.json eerst).
//
// Versleuteling: age (https://age-encryption.org/v1) met een X25519-sleutelpaar. Het panel bewaart alleen de publieke
// sleutel (recipient, `age1…`) en kan daarmee zonder de admin backups maken; de herstelsleutel (identity,
// `AGE-SECRET-KEY-1…`) ziet de admin één keer en staat nergens op de machine. age is streaming (ChaCha20-Poly1305 per
// blok van 64 KiB, STREAM-constructie), authenticeert elk blok en merkt een afgekapt bestand op. Het bestand is een
// gewoon age-bestand: `age -d -i sleutel.txt backup.tar.zst.age | zstd -d | tar -t` werkt ook zonder deze daemon.
//
// Sealer is de enige plek waar versleuteld wordt, zodat een andere implementatie (bv. die van de serverbackups) hem
// kan vervangen zonder de rest te wijzigen.
package paneldr

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"

	"filippo.io/age"

	"panel/daemon/internal/backup"
)

// Sealer versleutelt en ontsleutelt een stroom voor één herstelsleutel.
type Sealer interface {
	// Seal geeft een writer die versleuteld naar dst schrijft; Close rondt het bestand af (verplicht).
	Seal(dst io.Writer, recipient string) (io.WriteCloser, error)
	// Open ontsleutelt src. Een fout (verkeerde sleutel, beschadigd of afgekapt bestand) komt bij het lezen of meteen.
	Open(src io.Reader, identity string) (io.Reader, error)
}

// AgeSealer is de standaard-Sealer (age, X25519).
type AgeSealer struct{}

// ErrWrongKey: het archief is niet voor deze herstelsleutel versleuteld.
var ErrWrongKey = errors.New("this recovery key does not open this backup (wrong key, or a backup made with an older key)")

// Seal implementeert Sealer.
func (AgeSealer) Seal(dst io.Writer, recipient string) (io.WriteCloser, error) {
	r, err := age.ParseX25519Recipient(strings.TrimSpace(recipient))
	if err != nil {
		return nil, fmt.Errorf("invalid recipient (public key): %w", err)
	}
	return age.Encrypt(dst, r)
}

// Open implementeert Sealer.
func (AgeSealer) Open(src io.Reader, identity string) (io.Reader, error) {
	id, err := ParseIdentity(identity)
	if err != nil {
		return nil, err
	}
	r, err := age.Decrypt(src, id)
	if err != nil {
		var nm *age.NoIdentityMatchError
		if errors.As(err, &nm) {
			return nil, ErrWrongKey
		}
		return nil, fmt.Errorf("not a readable panel backup: %w", err)
	}
	return r, nil
}

// ParseIdentity leest een herstelsleutel: de regel AGE-SECRET-KEY-1… (een sleutelbestand met commentaarregels mag ook).
func ParseIdentity(s string) (*age.X25519Identity, error) {
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		id, err := age.ParseX25519Identity(strings.ToUpper(line))
		if err != nil {
			return nil, errors.New("invalid recovery key: expected AGE-SECRET-KEY-1… (as shown once in the panel)")
		}
		return id, nil
	}
	return nil, errors.New("no recovery key given")
}

// GenerateKey maakt een nieuw sleutelpaar: de herstelsleutel (geheim) en de publieke sleutel voor het panel.
func GenerateKey() (identity, recipient string, err error) {
	id, err := age.GenerateX25519Identity()
	if err != nil {
		return "", "", err
	}
	return id.String(), id.Recipient().String(), nil
}

// RecipientOf geeft de publieke sleutel van een herstelsleutel.
func RecipientOf(identity string) (string, error) {
	id, err := ParseIdentity(identity)
	if err != nil {
		return "", err
	}
	return id.Recipient().String(), nil
}

// ValidRecipient: een age-X25519-recipient (age1…).
func ValidRecipient(s string) bool {
	_, err := age.ParseX25519Recipient(s)
	return err == nil
}

// Fingerprint: korte, niet-geheime naam van een sleutelpaar (eerste 16 hex-tekens van SHA-256 over de recipient), zodat
// de admin ziet welke herstelsleutel een backup nodig heeft. Het panel rekent hetzelfde uit (server/panel-backups.ts).
func Fingerprint(recipient string) string {
	h := sha256.Sum256([]byte(strings.TrimSpace(recipient)))
	return hex.EncodeToString(h[:8])
}

// ---------- pakken en uitpakken ----------

// Packed is het resultaat van Pack.
type Packed struct {
	SHA256 string // van het versleutelde object
	MD5    string // idem (extra controle, zoals md5sum)
	Size   int64
}

// Pack leest de tar uit src en schrijft age(zstd(tar)) naar dst, met SHA-256, MD5 (één pass) en grootte van wat er
// geschreven is.
func Pack(s Sealer, dst io.Writer, src io.Reader, recipient string) (Packed, error) {
	h := backup.NewChecksums()
	cw := &countWriter{w: io.MultiWriter(dst, h)}
	enc, err := s.Seal(cw, recipient)
	if err != nil {
		return Packed{}, err
	}
	zw, err := backup.NewZstdWriter(enc)
	if err != nil {
		return Packed{}, err
	}
	if _, err := io.Copy(zw, src); err != nil {
		_ = zw.Close()
		return Packed{}, err
	}
	if err := zw.Close(); err != nil {
		return Packed{}, err
	}
	if err := enc.Close(); err != nil {
		return Packed{}, err
	}
	return Packed{SHA256: h.SHA256(), MD5: h.MD5(), Size: cw.n}, nil
}

// Unpack geeft de tar-stroom van een versleuteld archief.
func Unpack(s Sealer, src io.Reader, identity string) (io.ReadCloser, error) {
	r, err := s.Open(src, identity)
	if err != nil {
		return nil, err
	}
	return backup.NewZstdReader(r)
}

type countWriter struct {
	w io.Writer
	n int64
}

func (c *countWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}
