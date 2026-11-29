package backup

// Versleuteling van volledige backups (docs/backups.md, "Encryption").
//
// Formaat: age v1 (https://age-encryption.org/v1) met X25519-recipients. De header bevat per recipient een
// ingepakte bestandssleutel (een panelsleutel en, als die er is, de herstelsleutel van de admin); de payload is
// ChaCha20-Poly1305 in stukken van 64 KiB met een teller als nonce en een vlag op het laatste stuk (STREAM), dus
// afkappen, omwisselen of wijzigen van stukken valt op. Het object is dan `age -d -i sleutel.txt x.tar.zst.age | zstd -d | tar x`.
//
// Volgorde bij een backup: tar → zstd → age → (SHA-256 + upload). De SHA-256 gaat dus over de versleutelde bytes,
// zoals over het object op de locatie; herstellen controleert die checksum én de authenticatie van age.

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"strings"

	"filippo.io/age"
)

// AgeMagic is het begin van elk age-bestand.
const AgeMagic = "age-encryption.org/v1\n"

// MaxRecipients: panelsleutel + herstelsleutel(s); ruim genoeg, en een grens tegen misbruik.
const MaxRecipients = 8

// ErrNeedIdentity: de backup is versleuteld maar er kwam geen sleutel mee.
var ErrNeedIdentity = errors.New("the backup is encrypted, but no decryption key was given")

// ErrNotEncrypted: het panel verwacht een versleutelde backup, maar het object is dat niet (mogelijk vervangen).
var ErrNotEncrypted = errors.New("the backup should be encrypted, but the object is not: it may have been replaced")

// ParseRecipients controleert de publieke sleutels (`age1…`).
func ParseRecipients(rs []string) ([]age.Recipient, error) {
	if len(rs) > MaxRecipients {
		return nil, fmt.Errorf("%w: too many recipients", ErrInvalid)
	}
	out := make([]age.Recipient, 0, len(rs))
	for _, r := range rs {
		x, err := age.ParseX25519Recipient(strings.TrimSpace(r))
		if err != nil {
			return nil, fmt.Errorf("%w: invalid recipient", ErrInvalid)
		}
		out = append(out, x)
	}
	return out, nil
}

// ParseIdentity controleert een privésleutel (`AGE-SECRET-KEY-1…`). De fout noemt de sleutel nooit.
func ParseIdentity(s string) (age.Identity, error) {
	id, err := age.ParseX25519Identity(strings.TrimSpace(s))
	if err != nil {
		return nil, fmt.Errorf("%w: invalid decryption key", ErrInvalid)
	}
	return id, nil
}

// ValidRecipients is waar als rs leeg is of alleen geldige sleutels bevat.
func ValidRecipients(rs []string) bool { _, err := ParseRecipients(rs); return err == nil }

// ValidIdentity is waar als s leeg is of een geldige privésleutel.
func ValidIdentity(s string) bool {
	if s == "" {
		return true
	}
	_, err := ParseIdentity(s)
	return err == nil
}

// EncryptWriter versleutelt alles wat naar de writer gaat voor recipients en schrijft het naar w. Close schrijft het
// laatste stuk en moet dus altijd aangeroepen worden (w zelf wordt niet gesloten). Zonder recipients: w zelf (met een
// Close die niets doet).
func EncryptWriter(w io.Writer, recipients []string) (io.WriteCloser, error) {
	if len(recipients) == 0 {
		return nopWriteCloser{w}, nil
	}
	rs, err := ParseRecipients(recipients)
	if err != nil {
		return nil, err
	}
	return age.Encrypt(w, rs...)
}

type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }

// DecryptReader ontsleutelt een age-stroom met identity. Elk stuk wordt bij het lezen geauthenticeerd; een fout
// (gewijzigd, afgekapt) komt als leesfout.
func DecryptReader(r io.Reader, identity string) (io.Reader, error) {
	id, err := ParseIdentity(identity)
	if err != nil {
		return nil, err
	}
	out, err := age.Decrypt(r, id)
	if err != nil {
		return nil, fmt.Errorf("decrypting backup: %w", err)
	}
	return out, nil
}

// IsEncrypted kijkt naar het begin van r (zonder iets te verbruiken).
func IsEncrypted(br *bufio.Reader) bool {
	b, _ := br.Peek(len(AgeMagic))
	return string(b) == AgeMagic
}

// Plain geeft de onversleutelde tar.zst-stroom van een backupobject. Het formaat wordt aan de header herkend: een
// age-object wordt met identity ontsleuteld (zonder identity: ErrNeedIdentity), een oud object (zstd) gaat
// ongewijzigd door, behalve als wantEncrypted (het panel weet dat de backup versleuteld is): dan ErrNotEncrypted.
func Plain(r io.Reader, identity string, wantEncrypted bool) (io.Reader, error) {
	br := bufio.NewReaderSize(r, 64<<10)
	if !IsEncrypted(br) {
		if wantEncrypted {
			return nil, ErrNotEncrypted
		}
		return br, nil
	}
	if identity == "" {
		return nil, ErrNeedIdentity
	}
	return DecryptReader(br, identity)
}

// GenerateIdentity maakt een nieuw sleutelpaar (privé, publiek); voor tests en de CLI.
func GenerateIdentity() (string, string, error) {
	id, err := age.GenerateX25519Identity()
	if err != nil {
		return "", "", err
	}
	return id.String(), id.Recipient().String(), nil
}
