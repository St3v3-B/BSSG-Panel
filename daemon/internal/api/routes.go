package api

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"panel/daemon/internal/metrics"
	"panel/daemon/internal/server"
	"panel/daemon/internal/store"
	"panel/daemon/proxy"
)

// DNSChallenge zoals in openapi.yaml.
type DNSChallenge struct {
	Provider  string `json:"provider"`
	APIToken  string `json:"api_token"`
	ServerURL string `json:"server_url,omitempty"`
}

// Route is het Route-schema.
type Route struct {
	Host         string        `json:"host"`
	ServerUUID   string        `json:"server_uuid"`
	Port         *int          `json:"port"`
	RedirectTo   *string       `json:"redirect_to"`
	Wildcard     bool          `json:"wildcard"`
	ReadOnly     bool          `json:"read_only,omitempty"`
	DNSChallenge *DNSChallenge `json:"dns_challenge"`
}

// RouteWithStatus is het RouteWithStatus-schema.
type RouteWithStatus struct {
	Route
	SSLStatus string     `json:"ssl_status"`
	SSLError  *string    `json:"ssl_error"`
	CheckedAt *time.Time `json:"checked_at"`
}

// Routes is de routeset van de daemon (bron van waarheid) met opslag in routes.json.
type Routes struct {
	path   string
	box    *TokenBox
	router proxy.Router
	mgr    *server.Manager
	log    *slog.Logger

	mu     sync.Mutex
	routes map[string]Route
	// extra: routes die niet van deze node zijn (HTTP(S)-relay voor andere nodes); bij Sync erbij.
	extra func() []proxy.Route
	// relayed: true als deze node via een HTTP(S)-relay loopt; de certificaten staan dan bij de relay-node.
	relayed func() bool
	// mail: maildomeinen met autoconfig-/autodiscover-routes (mail_autoconfig.go, mail-autoconfig.json).
	mail map[string]bool
	// mtaSts: maildomeinen die ook een route mta-sts.<domein> krijgen (MTA-STS-policy van het panel).
	mtaSts map[string]bool
	// mailOn: autoconfig-routes zetten (SetMailAutoconfig; alleen lokale node met HTTP_MODE=direct).
	mailOn bool

	refreshMu sync.Mutex
}

// placeholder geeft de standaardpagina voor de staat van een website.
func placeholder(state string) proxy.Placeholder {
	switch state {
	case server.StateInstalling, server.StateInstallFailed:
		return proxy.PlaceholderInstalling
	case server.StateOffline, server.StateStopping:
		return proxy.PlaceholderOffline
	case server.StateDiskExceeded:
		return proxy.PlaceholderDisk
	}
	return proxy.PlaceholderNone
}

// Refresh zet de routes van een website opnieuw in de Router met de placeholder van
// zijn huidige staat. Geserialiseerd, en de staat wordt pas binnen de lock gelezen, zodat
// de laatste aanroep altijd de actuele staat zet.
func (r *Routes) Refresh(ctx context.Context, uuid string) {
	r.refreshMu.Lock()
	defer r.refreshMu.Unlock()
	if s, ok := r.mgr.Get(uuid); !ok || !s.IsWeb() {
		return
	}
	r.mu.Lock()
	var list []proxy.Route
	for _, rt := range r.routes {
		if rt.ServerUUID != uuid || (rt.RedirectTo != nil && *rt.RedirectTo != "") {
			continue
		}
		if pr, ok := r.toProxy(rt); ok {
			list = append(list, pr)
		}
	}
	r.mu.Unlock()
	for _, pr := range list {
		if err := r.router.SetRoute(ctx, pr); err != nil {
			r.log.Warn("placeholder bijwerken mislukt", "host", pr.Host, "err", err)
		}
	}
}

// TokenKeyFile is het sleutelbestand (naast routes.json) waarmee DNS-API-tokens op schijf versleuteld worden.
const TokenKeyFile = "token.key"

// NewRoutes laadt routes.json (als die bestaat). DNS-API-tokens staan daarin versleuteld (zie TokenBox,
// sleutel in token.key in dezelfde map); een oud bestand met een leesbaar token wordt meteen herschreven.
func NewRoutes(path string, router proxy.Router, mgr *server.Manager, log *slog.Logger) (*Routes, error) {
	box, err := LoadTokenBox(filepath.Join(filepath.Dir(path), TokenKeyFile))
	if err != nil {
		return nil, err
	}
	r := &Routes{path: path, box: box, router: router, mgr: mgr, log: log, routes: map[string]Route{}}
	var list []Route
	if err := store.ReadJSON(path, &list); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	migrate := false
	for _, rt := range list {
		if d := rt.DNSChallenge; d != nil && d.APIToken != "" {
			if IsSealed(d.APIToken) {
				tok, err := box.Open(rt.Host, d.APIToken)
				if err != nil {
					// Geen token in de log; het panel zet de route opnieuw bij de volgende wijziging van het domein.
					log.Warn("DNS token of route cannot be decrypted (token.key changed?); route kept without DNS challenge", "host", rt.Host)
					rt.DNSChallenge = nil
				} else {
					rt.DNSChallenge = &DNSChallenge{Provider: d.Provider, APIToken: tok, ServerURL: d.ServerURL}
				}
			} else {
				migrate = true // oud formaat: leesbaar token
			}
		}
		r.routes[rt.Host] = rt
	}
	if migrate {
		if err := r.saveLocked(); err != nil {
			log.Warn("routes.json: encrypting the DNS tokens failed", "err", err)
		} else {
			log.Info("routes.json: DNS tokens encrypted (migrated from plaintext)")
		}
	}
	if err := r.loadMail(); err != nil {
		return nil, fmt.Errorf("mail-autoconfig.json: %w", err)
	}
	return r, nil
}

// TokenBox geeft de sleutel voor DNS-tokens in de daemon-staat (ook voor relay.json).
func (r *Routes) TokenBox() *TokenBox { return r.box }

// saveLocked schrijft routes.json; DNS-tokens alleen versleuteld.
func (r *Routes) saveLocked() error {
	list := make([]Route, 0, len(r.routes))
	for _, rt := range r.routes {
		if d := rt.DNSChallenge; d != nil && d.APIToken != "" {
			sealed, err := r.box.Seal(rt.Host, d.APIToken)
			if err != nil {
				return err
			}
			rt.DNSChallenge = &DNSChallenge{Provider: d.Provider, APIToken: sealed, ServerURL: d.ServerURL}
		}
		list = append(list, rt)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Host < list[j].Host })
	return store.WriteJSON(r.path, list)
}

// toProxy zet een API-route om naar een proxy.Route.
func (r *Routes) toProxy(rt Route) (proxy.Route, bool) {
	pr := proxy.Route{Host: rt.Host, ServerUUID: rt.ServerUUID, Wildcard: rt.Wildcard, ReadOnly: rt.ReadOnly}
	if rt.RedirectTo != nil && *rt.RedirectTo != "" {
		pr.RedirectTo = *rt.RedirectTo
	}
	if rt.DNSChallenge != nil {
		pr.DNSChallenge = &proxy.DNSChallenge{Provider: rt.DNSChallenge.Provider, APIToken: rt.DNSChallenge.APIToken, ServerURL: rt.DNSChallenge.ServerURL}
	}
	port := 0
	if rt.Port != nil {
		port = *rt.Port
	} else if s, ok := r.mgr.Get(rt.ServerUUID); ok {
		if hp := s.Spec().HTTPPort; hp != nil {
			port = *hp
		}
	}
	if port == 0 && pr.RedirectTo == "" {
		return pr, false
	}
	pr.Upstream = proxy.Upstream{Container: server.ContainerName(rt.ServerUUID), Port: port}
	if s, ok := r.mgr.Get(rt.ServerUUID); ok {
		pr.Upstream.Network = server.SiteNetwork(rt.ServerUUID)
		// Game-routes krijgen nooit een placeholder.
		if s.IsWeb() && pr.RedirectTo == "" {
			pr.Placeholder = placeholder(s.State())
		}
	}
	return pr, true
}

// SetRelayed: zolang fn true geeft, controleert withStatus geen TLS op deze node (de relay-node heeft de
// certificaten; het panel vraagt de SSL-status daar op).
func (r *Routes) SetRelayed(fn func() bool) {
	r.mu.Lock()
	r.relayed = fn
	r.mu.Unlock()
}

// SetExtra zet de bron van routes voor andere nodes (relay). Eigen routes gaan voor bij gelijke host.
func (r *Routes) SetExtra(fn func() []proxy.Route) {
	r.mu.Lock()
	r.extra = fn
	r.mu.Unlock()
}

// All geeft de proxy-routes voor Sync.
func (r *Routes) All() []proxy.Route {
	r.mu.Lock()
	extra := r.extra
	out := make([]proxy.Route, 0, len(r.routes))
	for _, rt := range r.routes {
		if pr, ok := r.toProxy(rt); ok {
			out = append(out, pr)
		}
	}
	// Autoconfig-routes van maildomeinen: een eigen route (website) op dezelfde hostnaam gaat voor.
	for _, pr := range r.mailRoutesLocked() {
		if _, taken := r.routes[pr.Host]; !taken {
			out = append(out, pr)
		}
	}
	r.mu.Unlock()
	if extra != nil {
		own := make(map[string]bool, len(out))
		for _, pr := range out {
			own[pr.Host] = true
		}
		for _, pr := range extra() {
			if !own[pr.Host] {
				out = append(out, pr)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Host < out[j].Host })
	return out
}

// Sync zet de volledige routeset in de Router.
func (r *Routes) Sync(ctx context.Context) error {
	err := r.router.Sync(ctx, r.All())
	metrics.CaddySync(err)
	return err
}

// RemoveServer haalt alle routes van een server weg.
func (r *Routes) RemoveServer(ctx context.Context, uuid string) error {
	r.mu.Lock()
	var hosts []string
	for h, rt := range r.routes {
		if rt.ServerUUID == uuid {
			hosts = append(hosts, h)
			delete(r.routes, h)
		}
	}
	err := r.saveLocked()
	r.mu.Unlock()
	for _, h := range hosts {
		if e := r.router.RemoveRoute(ctx, h); e != nil && !errors.Is(e, proxy.ErrNotFound) {
			err = errors.Join(err, e)
		}
	}
	r.restoreMail(ctx, hosts)
	return err
}

func (r *Routes) withStatus(ctx context.Context, rt Route) RouteWithStatus {
	// Het DNS-token gaat nooit terug in een API-antwoord (alleen de provider).
	if rt.DNSChallenge != nil {
		rt.DNSChallenge = &DNSChallenge{Provider: rt.DNSChallenge.Provider}
	}
	out := RouteWithStatus{Route: rt, SSLStatus: string(proxy.SSLPending)}
	r.mu.Lock()
	relayed := r.relayed
	r.mu.Unlock()
	if relayed != nil && relayed() {
		e := "certificate managed by the HTTP(S) relay node"
		out.SSLError = &e
		return out
	}
	st, err := r.router.Status(ctx, rt.Host)
	switch {
	case err == nil:
		out.SSLStatus = string(st.SSL)
		if st.Error != "" {
			e := st.Error
			out.SSLError = &e
		}
		if !st.CheckedAt.IsZero() {
			t := st.CheckedAt.UTC()
			out.CheckedAt = &t
		}
	case errors.Is(err, proxy.ErrNotFound):
	default:
		e := err.Error()
		out.SSLError = &e
	}
	return out
}

var hostRe = regexp.MustCompile(`^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func normHost(h string) string { return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(h)), ".") }

// ---------- handlers ----------

func (a *API) listRoutes(w http.ResponseWriter, r *http.Request) {
	a.routes.mu.Lock()
	list := make([]Route, 0, len(a.routes.routes))
	for _, rt := range a.routes.routes {
		list = append(list, rt)
	}
	a.routes.mu.Unlock()
	sort.Slice(list, func(i, j int) bool { return list[i].Host < list[j].Host })
	out := make([]RouteWithStatus, 0, len(list))
	for _, rt := range list {
		out = append(out, a.routes.withStatus(r.Context(), rt))
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *API) getRoute(w http.ResponseWriter, r *http.Request) {
	host := normHost(r.PathValue("host"))
	a.routes.mu.Lock()
	rt, ok := a.routes.routes[host]
	a.routes.mu.Unlock()
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "no route for "+host)
		return
	}
	writeJSON(w, http.StatusOK, a.routes.withStatus(r.Context(), rt))
}

func (a *API) setRoute(w http.ResponseWriter, r *http.Request) {
	host := normHost(r.PathValue("host"))
	var rt Route
	if !decode(w, r, &rt) {
		return
	}
	if rt.Host != "" && normHost(rt.Host) != host {
		writeErr(w, http.StatusBadRequest, "bad_request", "host in body differs from the path")
		return
	}
	rt.Host = host
	if !hostRe.MatchString(host) {
		writeErr(w, http.StatusBadRequest, "bad_request", "ongeldige hostnaam")
		return
	}
	if strings.HasPrefix(host, "*.") {
		rt.Wildcard = true
	}
	rt.ServerUUID = strings.ToLower(rt.ServerUUID)
	if rt.Port != nil && (*rt.Port < 1 || *rt.Port > 65535) {
		writeErr(w, http.StatusBadRequest, "bad_request", "port invalid")
		return
	}
	if rt.RedirectTo != nil {
		v := normHost(*rt.RedirectTo)
		if v != "" && !hostRe.MatchString(v) {
			writeErr(w, http.StatusBadRequest, "bad_request", "redirect_to invalid")
			return
		}
		rt.RedirectTo = &v
	}
	if d := rt.DNSChallenge; d != nil && (d.APIToken == "" || (d.Provider != "cloudflare" && d.Provider != "powerdns") || (d.Provider == "powerdns" && !proxy.ValidDNSServerURL(d.ServerURL))) {
		writeErr(w, http.StatusBadRequest, "bad_request", "dns_challenge invalid")
		return
	}
	if _, ok := a.mgr.Get(rt.ServerUUID); !ok {
		writeErr(w, http.StatusNotFound, "not_found", "server_uuid onbekend op deze node")
		return
	}
	if s, _ := a.mgr.Get(rt.ServerUUID); !s.IsWeb() && (rt.RedirectTo == nil || *rt.RedirectTo == "") {
		if rt.Port == nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "port is required for game servers")
			return
		}
		if err := a.mgr.EnsureGameNetwork(r.Context(), rt.ServerUUID); err != nil {
			writeErr(w, http.StatusInternalServerError, "internal", err.Error())
			return
		}
	}
	pr, ok := a.routes.toProxy(rt)
	if !ok {
		writeErr(w, http.StatusBadRequest, "bad_request", "no port and the server has no http_port")
		return
	}
	a.routes.mu.Lock()
	a.routes.routes[host] = rt
	err := a.routes.saveLocked()
	a.routes.mu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal", err.Error())
		return
	}
	out := a.routes.withStatus(r.Context(), rt)
	if err := a.routes.router.SetRoute(r.Context(), pr); err != nil {
		// Opgeslagen; de volgende Sync probeert het opnieuw.
		a.log.Warn("route naar Caddy mislukt", "host", host, "err", err)
		metrics.CaddyRoute(err, rt.ServerUUID)
		e := "router: " + err.Error()
		out.SSLError = &e
	} else {
		out = a.routes.withStatus(r.Context(), rt)
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *API) removeRoute(w http.ResponseWriter, r *http.Request) {
	host := normHost(r.PathValue("host"))
	a.routes.mu.Lock()
	_, ok := a.routes.routes[host]
	if ok {
		delete(a.routes.routes, host)
	}
	err := a.routes.saveLocked()
	a.routes.mu.Unlock()
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "no route for "+host)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal", err.Error())
		return
	}
	if err := a.routes.router.RemoveRoute(r.Context(), host); err != nil && !errors.Is(err, proxy.ErrNotFound) {
		a.log.Warn("route uit Caddy halen mislukt", "host", host, "err", err)
		metrics.CaddyRoute(err, "")
	}
	a.routes.restoreMail(r.Context(), []string{host})
	w.WriteHeader(http.StatusNoContent)
}

// ---------- DNS-tokens op schijf ----------

// TokenBox versleutelt DNS-API-tokens voor opslag in de daemon-staat (routes.json, relay.json) met
// AES-256-GCM. De sleutel (32 willekeurige bytes) staat in een eigen bestand met mode 0600 in de
// state-map en wordt aangemaakt als hij ontbreekt. Bewust geen afleiding van NODE_TOKEN: dat token kan
// geroteerd worden, en dan zouden de opgeslagen tokens onleesbaar worden.
//
// Formaat in het JSON-veld api_token: "enc:v1:" + base64url(nonce || ciphertext). De hostnaam is de
// associated data, zodat een versleuteld token niet naar een andere route gekopieerd kan worden.
type TokenBox struct{ aead cipher.AEAD }

const sealedPrefix = "enc:v1:"

// IsSealed: s is een versleuteld token (en geen leesbaar token uit een oud bestand).
func IsSealed(s string) bool { return strings.HasPrefix(s, sealedPrefix) }

// LoadTokenBox leest de sleutel uit path, of maakt hem aan (0600) als het bestand niet bestaat.
func LoadTokenBox(path string) (*TokenBox, error) {
	key, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		key, err = createTokenKey(path)
	}
	if err != nil {
		return nil, fmt.Errorf("token key %s: %w", path, err)
	}
	if len(key) != 32 {
		return nil, fmt.Errorf("token key %s: expected 32 bytes, found %d", path, len(key))
	}
	if fi, err := os.Stat(path); err == nil && fi.Mode().Perm()&0o077 != 0 {
		_ = os.Chmod(path, 0o600)
	}
	return newTokenBox(key)
}

func newTokenBox(key []byte) (*TokenBox, error) {
	blk, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(blk)
	if err != nil {
		return nil, err
	}
	return &TokenBox{aead: aead}, nil
}

func createTokenKey(path string) ([]byte, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, fs.ErrExist) {
		return os.ReadFile(path) // tegelijk aangemaakt
	}
	if err != nil {
		return nil, err
	}
	_, err = f.Write(key)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(path)
		return nil, err
	}
	return key, nil
}

func tokenAAD(host string) []byte { return []byte("panel-dns-token-v1|" + strings.ToLower(host)) }

// Seal versleutelt tok voor host. Een al versleuteld token komt ongewijzigd terug.
func (b *TokenBox) Seal(host, tok string) (string, error) {
	if tok == "" || IsSealed(tok) {
		return tok, nil
	}
	nonce := make([]byte, b.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	ct := b.aead.Seal(nonce, nonce, []byte(tok), tokenAAD(host))
	return sealedPrefix + base64.RawURLEncoding.EncodeToString(ct), nil
}

// errTokenOpen bevat bewust niets van de invoer.
var errTokenOpen = errors.New("DNS token cannot be decrypted")

// Open ontsleutelt een met Seal versleuteld token van host. Een leesbaar (oud) token komt ongewijzigd terug.
func (b *TokenBox) Open(host, s string) (string, error) {
	if !IsSealed(s) {
		return s, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(s, sealedPrefix))
	ns := b.aead.NonceSize()
	if err != nil || len(raw) < ns+b.aead.Overhead() {
		return "", errTokenOpen
	}
	pt, err := b.aead.Open(nil, raw[:ns], raw[ns:], tokenAAD(host))
	if err != nil {
		return "", errTokenOpen
	}
	return string(pt), nil
}
