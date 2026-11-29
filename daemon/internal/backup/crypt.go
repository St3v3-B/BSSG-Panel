package backup

// Versleuteling van volledige backups (docs/backups.md, "Encryption"); de age-implementatie zelf staat in
// internal/agecrypt (dezelfde als voor panelbackups).
//
// Formaat: age v1 met X25519-recipients: een panelsleutel en, als die er is, de herstelsleutel van de admin. Het object
// is dan `age -d -i sleutel.txt x.tar.zst.age | zstd -d | tar x`.
//
// Volgorde bij een backup: tar → zstd → age → (SHA-256 + upload). De SHA-256 gaat dus over de versleutelde bytes,
// zoals over het object op de locatie; herstellen controleert die checksum én de authenticatie van age.

import (
	"bufio"
	"errors"
	"fmt"
	"io"

	"panel/daemon/internal/agecrypt"
)

// ErrNeedIdentity: de backup is versleuteld maar er kwam geen sleutel mee.
var ErrNeedIdentity = errors.New("the backup is encrypted, but no decryption key was given")

// ErrNotEncrypted: het panel verwacht een versleutelde backup, maar het object is dat niet (mogelijk vervangen).
var ErrNotEncrypted = errors.New("the backup should be encrypted, but the object is not: it may have been replaced")

// ValidRecipients is waar als rs leeg is of alleen geldige sleutels bevat (hoogstens agecrypt.MaxRecipients).
func ValidRecipients(rs []string) bool { _, err := agecrypt.ParseRecipients(rs); return err == nil }

// ValidIdentity is waar als s leeg is of een geldige privésleutel.
func ValidIdentity(s string) bool {
	if s == "" {
		return true
	}
	_, err := agecrypt.ParseIdentities(s)
	return err == nil
}

// EncryptWriter versleutelt alles wat naar de writer gaat voor recipients en schrijft het naar w. Close schrijft het
// laatste stuk en moet dus altijd aangeroepen worden (w zelf wordt niet gesloten). Zonder recipients: w zelf (met een
// Close die niets doet).
func EncryptWriter(w io.Writer, recipients []string) (io.WriteCloser, error) {
	if len(recipients) == 0 {
		return nopWriteCloser{w}, nil
	}
	enc, err := agecrypt.Encrypt(w, recipients...)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	return enc, nil
}

type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }

// DecryptReader ontsleutelt een age-stroom met identity. Elk stuk wordt bij het lezen geauthenticeerd; een fout
// (gewijzigd, afgekapt) komt als leesfout.
func DecryptReader(r io.Reader, identity string) (io.Reader, error) {
	out, err := agecrypt.Decrypt(r, identity)
	switch {
	case errors.Is(err, agecrypt.ErrInvalidIdentity):
		return nil, fmt.Errorf("%w: invalid decryption key", ErrInvalid)
	case err != nil:
		return nil, fmt.Errorf("decrypting backup: %w", err)
	}
	return out, nil
}

// Plain geeft de onversleutelde tar.zst-stroom van een backupobject. Het formaat wordt aan de header herkend: een
// age-object wordt met identity ontsleuteld (zonder identity: ErrNeedIdentity), een oud object (zstd) gaat
// ongewijzigd door, behalve als wantEncrypted (het panel weet dat de backup versleuteld is): dan ErrNotEncrypted.
func Plain(r io.Reader, identity string, wantEncrypted bool) (io.Reader, error) {
	br := bufio.NewReaderSize(r, 64<<10)
	if !agecrypt.IsEncrypted(br) {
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
