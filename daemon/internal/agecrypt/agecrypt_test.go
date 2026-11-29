package agecrypt

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"os"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"
)

// Vaste sleutelparen. Het eerste staat ook in apps/web/server/lib/age-keys.test.ts (panelsleutel van serverbackups),
// het tweede is door het panel gemaakt (herstelsleutel van panelbackups) en staat daar ook.
const (
	vectorIdentity  = "AGE-SECRET-KEY-1NMWVW58GSKF58KZZX32KQ8YGWYLZFTDP4P3NLS3FFQZVW6Q7W2VQ0PPR95"
	vectorRecipient = "age1sd4g2svmznq9g7qcujg3vplxgxtqltmpez30njdrdp2hfv03egzsz0xekm"

	tsIdentity    = "AGE-SECRET-KEY-1VPP4Q9HQ6S0SWRPNZPCJEMNLA9LZHZ3XME53SDRZGG0L8PJ0D3DQLDQ3QZ"
	tsRecipient   = "age1hq5z2m37783sn7l8tphvqs4gjk3adf3hlyagqvd9l0l8v3rg84yqw62qtj"
	tsFingerprint = "1008e98efa91151c"
)

func seal(t *testing.T, plain []byte, recipients ...string) []byte {
	t.Helper()
	var buf bytes.Buffer
	w, err := Encrypt(&buf, recipients...)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(plain); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func open(identity string, ct []byte) ([]byte, error) {
	r, err := Decrypt(bytes.NewReader(ct), identity)
	if err != nil {
		return nil, err
	}
	return io.ReadAll(r)
}

func TestVectors(t *testing.T) {
	for _, v := range [][2]string{{vectorIdentity, vectorRecipient}, {tsIdentity, tsRecipient}} {
		rec, err := RecipientOf(v[0])
		if err != nil || rec != v[1] {
			t.Fatalf("recipient %q %v", rec, err)
		}
		if got, err := open(v[0], seal(t, []byte("vector"), v[1])); err != nil || string(got) != "vector" {
			t.Fatalf("round trip: %v", err)
		}
	}
	if Fingerprint(tsRecipient) != tsFingerprint || Fingerprint(" "+tsRecipient+"\n") != tsFingerprint {
		t.Fatal("fingerprint")
	}
	// Kleine letters en een sleutelbestand met commentaar werken ook.
	if rec, err := RecipientOf("# created: today\n" + strings.ToLower(tsIdentity) + "\n"); err != nil || rec != tsRecipient {
		t.Fatalf("key file: %q %v", rec, err)
	}
	if !ValidRecipient(tsRecipient) || ValidRecipient("age1xyz") || ValidRecipient(tsIdentity) {
		t.Fatal("ValidRecipient")
	}
}

// Objecten gemaakt met de vorige implementaties (backup.EncryptWriter en paneldr.Pack, vóór dit pakket bestond):
// het formaat mag niet veranderen, dus die moeten met deze code te openen blijven.
func TestLegacyObjects(t *testing.T) {
	ct, err := os.ReadFile("testdata/legacy-backup.age")
	if err != nil {
		t.Fatal(err)
	}
	want := append(bytes.Repeat([]byte("legacy server backup\n"), 4000), []byte("end\n")...)
	if got, err := open(vectorIdentity, ct); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("legacy server backup: %v", err)
	}
	if !IsEncrypted(bufio.NewReader(bytes.NewReader(ct))) {
		t.Fatal("IsEncrypted")
	}

	pb, err := os.ReadFile("testdata/legacy-panel-backup.tar.zst.age")
	if err != nil {
		t.Fatal(err)
	}
	r, err := Decrypt(bytes.NewReader(pb), tsIdentity)
	if err != nil {
		t.Fatal(err)
	}
	zr, err := zstd.NewReader(r)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	tarBytes, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	wantTar, _ := os.ReadFile("testdata/legacy-panel-backup.tar")
	if !bytes.Equal(tarBytes, wantTar) {
		t.Fatal("legacy panel backup: tar differs")
	}
	// Een andere sleutel opent hem niet.
	if _, err := open(vectorIdentity, pb); !errors.Is(err, ErrWrongKey) {
		t.Fatalf("wrong key: %v", err)
	}
}

func TestTwoRecipientsAndKeyring(t *testing.T) {
	aPriv, aPub, _ := Generate()
	bPriv, bPub, _ := Generate()
	cPriv, _, _ := Generate()
	plain := bytes.Repeat([]byte("backup data "), 50_000) // > 64 KiB: meerdere STREAM-stukken
	ct := seal(t, plain, aPub, bPub)
	if !bytes.HasPrefix(ct, []byte(Magic)) || bytes.Contains(ct, []byte("backup data")) {
		t.Fatal("geen age-object of klare tekst zichtbaar")
	}
	for _, id := range []string{aPriv, bPriv, cPriv + "\n" + bPriv} {
		if got, err := open(id, ct); err != nil || !bytes.Equal(got, plain) {
			t.Fatalf("ontsleutelen: %v", err)
		}
	}
	if _, err := open(cPriv, ct); !errors.Is(err, ErrWrongKey) {
		t.Fatalf("verwacht ErrWrongKey: %v", err)
	}
	if _, err := open("", ct); !errors.Is(err, ErrNoIdentity) {
		t.Fatalf("verwacht ErrNoIdentity: %v", err)
	}
	if _, err := Encrypt(io.Discard); !errors.Is(err, ErrNoRecipients) {
		t.Fatal("zonder recipients")
	}
}

func TestTamperingAndTruncation(t *testing.T) {
	priv, pub, _ := Generate()
	ct := seal(t, bytes.Repeat([]byte("x"), 200_000), pub)
	read := func(b []byte) error { _, err := open(priv, b); return err }
	if err := read(ct); err != nil {
		t.Fatal(err)
	}
	flipped := bytes.Clone(ct)
	flipped[len(flipped)-100] ^= 1
	if read(flipped) == nil {
		t.Fatal("gewijzigd stuk niet opgemerkt")
	}
	// Afgekapt op een stukgrens (64 KiB + tag): de laatste-stuk-vlag ontbreekt.
	hdrEnd := bytes.Index(ct, []byte("\n---"))
	hdrEnd += bytes.IndexByte(ct[hdrEnd+1:], '\n') + 2
	if read(ct[:hdrEnd+16+(64<<10)+16]) == nil {
		t.Fatal("afgekapt object niet opgemerkt")
	}
}

func TestValidation(t *testing.T) {
	priv, pub, _ := Generate()
	many := make([]string, MaxRecipients+1)
	for i := range many {
		many[i] = pub
	}
	if _, err := ParseRecipients(many); err == nil {
		t.Fatal("te veel recipients toegestaan")
	}
	if _, err := ParseRecipients([]string{priv}); err == nil {
		t.Fatal("privésleutel als recipient")
	}
	for _, bad := range []string{pub, "AGE-SECRET-KEY-1XYZ", "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ"} {
		_, err := ParseIdentity(bad)
		if err == nil || strings.Contains(err.Error(), "QQQQ") || strings.Contains(err.Error(), "age1") {
			t.Fatalf("%q: %v", bad, err)
		}
	}
}
