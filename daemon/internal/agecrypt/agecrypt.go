// Package agecrypt is de enige age-implementatie van de daemon: versleutelde server- en mailbackups
// (internal/backup) en panelbackups (internal/paneldr) gebruiken allebei dit pakket.
//
// Formaat: age v1 (https://age-encryption.org/v1) met X25519-recipients. De header bevat per recipient een ingepakte
// bestandssleutel; de payload is ChaCha20-Poly1305 in stukken van 64 KiB met een teller als nonce en een vlag op het
// laatste stuk (STREAM), dus afkappen, omwisselen of wijzigen van stukken valt op. Een object van hier is een gewoon
// age-bestand: `age -d -i sleutel.txt x.age` werkt ook zonder deze daemon, en andersom.
//
// Sleutels:
//   - recipient (publiek): `age1…`;
//   - identity (privé): `AGE-SECRET-KEY-1…`, los of als sleutelbestand zoals age-keygen het schrijft (regels met # zijn
//     commentaar; hoofd- of kleine letters). Fouten noemen de sleutel nooit;
//   - vingerafdruk: eerste 16 hex-tekens van SHA-256 over de recipient (het panel rekent hetzelfde uit,
//     apps/web/server/lib/age-keys.ts).
//
// Het panel maakt de sleutels (apps/web/server/lib/age-keys.ts); testvectoren en vaste versleutelde objecten in
// testdata/ bewaken dat panel, daemon en eerder gemaakte backups op elkaar blijven passen.
package agecrypt

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"

	"filippo.io/age"
)

// Magic is het begin van elk age-bestand.
const Magic = "age-encryption.org/v1\n"

// MaxRecipients: panelsleutel + herstelsleutel(s); ruim genoeg, en een grens tegen misbruik.
const MaxRecipients = 8

var (
	// ErrInvalidRecipient: geen geldige publieke sleutel, of te veel.
	ErrInvalidRecipient = errors.New("invalid recipient (public key)")
	// ErrInvalidIdentity: geen geldige privésleutel (de fout noemt de sleutel niet).
	ErrInvalidIdentity = errors.New("invalid decryption key: expected AGE-SECRET-KEY-1…")
	// ErrNoIdentity: er kwam geen sleutel mee.
	ErrNoIdentity = errors.New("no decryption key given")
	// ErrNoRecipients: versleutelen zonder ontvanger.
	ErrNoRecipients = errors.New("no recipients")
	// ErrWrongKey: het object is niet voor (een van) deze sleutel(s) versleuteld.
	ErrWrongKey = errors.New("this key does not open this file")
)

// ParseRecipient controleert één publieke sleutel (`age1…`, witruimte eromheen mag).
func ParseRecipient(s string) (*age.X25519Recipient, error) {
	r, err := age.ParseX25519Recipient(strings.TrimSpace(s))
	if err != nil {
		return nil, ErrInvalidRecipient
	}
	return r, nil
}

// ParseRecipients controleert een lijst publieke sleutels (hoogstens MaxRecipients).
func ParseRecipients(rs []string) ([]age.Recipient, error) {
	if len(rs) > MaxRecipients {
		return nil, fmt.Errorf("%w: too many recipients", ErrInvalidRecipient)
	}
	out := make([]age.Recipient, 0, len(rs))
	for _, s := range rs {
		r, err := ParseRecipient(s)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}

// ParseIdentities leest alle privésleutels uit s: één sleutel, of een sleutelbestand met commentaarregels (#) en
// eventueel meer sleutels (één per regel).
func ParseIdentities(s string) ([]*age.X25519Identity, error) {
	var out []*age.X25519Identity
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		id, err := age.ParseX25519Identity(strings.ToUpper(line))
		if err != nil {
			return nil, ErrInvalidIdentity
		}
		out = append(out, id)
	}
	if len(out) == 0 {
		return nil, ErrNoIdentity
	}
	return out, nil
}

// ParseIdentity leest één privésleutel (de eerste uit een sleutelbestand).
func ParseIdentity(s string) (*age.X25519Identity, error) {
	ids, err := ParseIdentities(s)
	if err != nil {
		return nil, err
	}
	return ids[0], nil
}

// Encrypt geeft een writer die alles voor recipients versleuteld naar w schrijft. Close schrijft het laatste stuk en
// moet altijd aangeroepen worden (w zelf wordt niet gesloten).
func Encrypt(w io.Writer, recipients ...string) (io.WriteCloser, error) {
	if len(recipients) == 0 {
		return nil, ErrNoRecipients
	}
	rs, err := ParseRecipients(recipients)
	if err != nil {
		return nil, err
	}
	return age.Encrypt(w, rs...)
}

// Decrypt ontsleutelt een age-stroom met de sleutel(s) in identity. Elk stuk wordt bij het lezen geauthenticeerd; een
// gewijzigd of afgekapt object geeft een leesfout. Past geen van de sleutels: ErrWrongKey.
func Decrypt(r io.Reader, identity string) (io.Reader, error) {
	ids, err := ParseIdentities(identity)
	if err != nil {
		return nil, err
	}
	is := make([]age.Identity, len(ids))
	for i, id := range ids {
		is[i] = id
	}
	out, err := age.Decrypt(r, is...)
	if err != nil {
		var nm *age.NoIdentityMatchError
		if errors.As(err, &nm) {
			return nil, ErrWrongKey
		}
		return nil, fmt.Errorf("not a readable age file: %w", err)
	}
	return out, nil
}

// IsEncrypted kijkt naar het begin van br (zonder iets te verbruiken).
func IsEncrypted(br *bufio.Reader) bool {
	b, _ := br.Peek(len(Magic))
	return string(b) == Magic
}

// Generate maakt een nieuw sleutelpaar: (identity, recipient).
func Generate() (identity, recipient string, err error) {
	id, err := age.GenerateX25519Identity()
	if err != nil {
		return "", "", err
	}
	return id.String(), id.Recipient().String(), nil
}

// RecipientOf geeft de publieke sleutel bij een privésleutel.
func RecipientOf(identity string) (string, error) {
	id, err := ParseIdentity(identity)
	if err != nil {
		return "", err
	}
	return id.Recipient().String(), nil
}

// ValidRecipient: een age-X25519-recipient (age1…).
func ValidRecipient(s string) bool { _, err := ParseRecipient(s); return err == nil }

// Fingerprint: korte, niet-geheime naam van een sleutelpaar (eerste 16 hex-tekens van SHA-256 over de recipient).
func Fingerprint(recipient string) string {
	h := sha256.Sum256([]byte(strings.TrimSpace(recipient)))
	return hex.EncodeToString(h[:8])
}
