package api

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"panel/daemon/internal/store"
	"panel/daemon/proxy"
)

// Nep-token in het formaat van Cloudflare (geen echt token).
const testDNSToken = "NepCloudflareToken0123456789abcdefghijkl"

func TestTokenBoxSealOpen(t *testing.T) {
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "state", TokenKeyFile)
	box, err := LoadTokenBox(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(keyPath)
	if err != nil || fi.Size() != 32 || fi.Mode().Perm() != 0o600 {
		t.Fatalf("sleutelbestand: %v %v", fi, err)
	}
	sealed, err := box.Seal("*.wild.test", testDNSToken)
	if err != nil {
		t.Fatal(err)
	}
	if !IsSealed(sealed) || strings.Contains(sealed, testDNSToken) {
		t.Fatalf("niet versleuteld: %q", sealed)
	}
	if again, _ := box.Seal("*.wild.test", testDNSToken); again == sealed {
		t.Fatal("zelfde nonce twee keer")
	}
	if again, _ := box.Seal("*.wild.test", sealed); again != sealed {
		t.Fatal("dubbel versleuteld")
	}
	got, err := box.Open("*.WILD.test", sealed)
	if err != nil || got != testDNSToken {
		t.Fatalf("open = %q, %v", got, err)
	}
	// Andere host (associated data), geknoeid of afgekapt: fout zonder de invoer in de melding.
	if _, err := box.Open("andere.test", sealed); err == nil {
		t.Fatal("token van een andere route geaccepteerd")
	}
	tampered := sealed[:len(sealed)-2] + "AA"
	if _, err := box.Open("*.wild.test", tampered); err == nil || strings.Contains(err.Error(), tampered) {
		t.Fatalf("geknoeid: %v", err)
	}
	if _, err := box.Open("*.wild.test", sealedPrefix+"kort"); err == nil {
		t.Fatal("afgekapt geaccepteerd")
	}
	// Leesbaar (oud) token: ongewijzigd.
	if got, err := box.Open("x.test", testDNSToken); err != nil || got != testDNSToken {
		t.Fatal(got, err)
	}

	// Opnieuw laden: zelfde sleutel; een te ruime mode wordt 0600.
	if err := os.Chmod(keyPath, 0o644); err != nil {
		t.Fatal(err)
	}
	box2, err := LoadTokenBox(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := box2.Open("*.wild.test", sealed); err != nil || got != testDNSToken {
		t.Fatalf("na herladen: %q %v", got, err)
	}
	if fi, _ := os.Stat(keyPath); fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", fi.Mode())
	}
	// Andere sleutel: niet te openen.
	other, err := LoadTokenBox(filepath.Join(dir, "ander.key"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.Open("*.wild.test", sealed); err == nil {
		t.Fatal("geopend met een andere sleutel")
	}
	// Kapot sleutelbestand: fout.
	bad := filepath.Join(dir, "kapot.key")
	_ = os.WriteFile(bad, []byte("te kort"), 0o600)
	if _, err := LoadTokenBox(bad); err == nil {
		t.Fatal("kapotte sleutel geaccepteerd")
	}
}

func testRoutesLogger(buf *bytes.Buffer) *slog.Logger {
	return slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

// Een oud routes.json met een leesbaar token wordt bij het laden versleuteld herschreven; het token
// blijft bruikbaar (ook na nog een herstart) en staat niet in het bestand of de log.
func TestRoutesMigratePlaintextToken(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state", "routes.json")
	port := 9000
	old := []Route{
		{Host: "*.wild.test", ServerUUID: "u1", Port: &port, Wildcard: true, DNSChallenge: &DNSChallenge{Provider: "cloudflare", APIToken: testDNSToken}},
		{Host: "site.test", ServerUUID: "u1", Port: &port},
	}
	if err := store.WriteJSON(path, old); err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	r, err := NewRoutes(path, proxy.NewFake(), nil, testRoutesLogger(&logs))
	if err != nil {
		t.Fatal(err)
	}
	if d := r.routes["*.wild.test"].DNSChallenge; d == nil || d.APIToken != testDNSToken || d.Provider != "cloudflare" {
		t.Fatalf("in het geheugen: %+v", d)
	}
	b, _ := os.ReadFile(path)
	if bytes.Contains(b, []byte(testDNSToken)) || !bytes.Contains(b, []byte(sealedPrefix)) {
		t.Fatalf("routes.json niet gemigreerd:\n%s", b)
	}
	var disk []Route
	if err := json.Unmarshal(b, &disk); err != nil || len(disk) != 2 || disk[0].DNSChallenge == nil || disk[0].DNSChallenge.Provider != "cloudflare" || disk[1].DNSChallenge != nil {
		t.Fatalf("routes.json: %s (%v)", b, err)
	}
	if fi, err := os.Stat(filepath.Join(dir, "state", TokenKeyFile)); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("token.key: %v %v", fi, err)
	}

	// Opnieuw laden (versleuteld formaat): zelfde token, bestand ongewijzigd.
	r2, err := NewRoutes(path, proxy.NewFake(), nil, testRoutesLogger(&logs))
	if err != nil {
		t.Fatal(err)
	}
	if d := r2.routes["*.wild.test"].DNSChallenge; d == nil || d.APIToken != testDNSToken {
		t.Fatalf("na herladen: %+v", d)
	}
	if b2, _ := os.ReadFile(path); !bytes.Equal(b, b2) {
		t.Fatal("routes.json zonder reden herschreven")
	}

	// Opslaan na een wijziging: weer versleuteld.
	r2.mu.Lock()
	r2.routes["*.ander.test"] = Route{Host: "*.ander.test", ServerUUID: "u1", Port: &port, Wildcard: true, DNSChallenge: &DNSChallenge{Provider: "cloudflare", APIToken: testDNSToken}}
	err = r2.saveLocked()
	r2.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if b3, _ := os.ReadFile(path); bytes.Contains(b3, []byte(testDNSToken)) {
		t.Fatalf("token leesbaar na opslaan:\n%s", b3)
	}
	// Opslaan verandert de routes in het geheugen niet.
	if d := r2.routes["*.ander.test"].DNSChallenge; d.APIToken != testDNSToken {
		t.Fatal("token in het geheugen overschreven", d)
	}

	// Sleutel weg: route blijft, zonder DNS-challenge; geen token in de log.
	if err := os.Remove(filepath.Join(dir, "state", TokenKeyFile)); err != nil {
		t.Fatal(err)
	}
	r3, err := NewRoutes(path, proxy.NewFake(), nil, testRoutesLogger(&logs))
	if err != nil {
		t.Fatal(err)
	}
	if rt, ok := r3.routes["*.wild.test"]; !ok || rt.DNSChallenge != nil {
		t.Fatalf("zonder sleutel: %+v %v", rt, ok)
	}
	if !strings.Contains(logs.String(), "cannot be decrypted") {
		t.Fatalf("geen waarschuwing in de log:\n%s", logs.String())
	}
	if strings.Contains(logs.String(), testDNSToken) {
		t.Fatalf("token in de log:\n%s", logs.String())
	}
}
