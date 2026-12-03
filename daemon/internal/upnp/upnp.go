// Package upnp zet poorten open in de (thuis)router van deze node met UPnP IGD. Standaard uit; uit en zonder eigen
// openstaande poorten raakt de daemon het netwerk niet aan. Andermans regels in de router worden nooit overschreven of
// verwijderd: een regel is van ons als de omschrijving klopt.
package upnp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// Settings is wat de admin kiest.
type Settings struct {
	Enabled bool `json:"enabled"`
	Games   bool `json:"games"`
	SFTP    bool `json:"sftp"`
	Web     bool `json:"web"`
	Mail    bool `json:"mail"`
}

// Port is een gewenste poort.
type Port struct {
	Port  int    `json:"port"`
	Proto string `json:"proto"`
	// Kind: game, sftp, web of mail.
	Kind       string `json:"kind"`
	ServerUUID string `json:"server_uuid,omitempty"`
}

// PortStatus is een poort met uitkomst: open, conflict, error of pending.
type PortStatus struct {
	Port
	State string `json:"state"`
	Error string `json:"error,omitempty"`
}

// Status is GET /api/upnp. State: off, working, ok, no_gateway, public_ip of error.
type Status struct {
	Settings   Settings     `json:"settings"`
	State      string       `json:"state"`
	Error      string       `json:"error,omitempty"`
	LanIP      string       `json:"lan_ip,omitempty"`
	Gateway    string       `json:"gateway,omitempty"`
	ExternalIP string       `json:"external_ip,omitempty"`
	DoubleNAT  bool         `json:"double_nat"`
	Ports      []PortStatus `json:"ports"`
	// Leftover: eigen regels die nog in de router staan omdat sluiten (nog) niet lukte.
	Leftover  int        `json:"leftover"`
	CheckedAt *time.Time `json:"checked_at,omitempty"`
}

type owned struct {
	Port   int       `json:"port"`
	Proto  string    `json:"proto"`
	Client string    `json:"client"`
	Added  time.Time `json:"added"`
}

type key struct {
	proto string
	port  int
}

const (
	leaseTime  = time.Hour
	renewAfter = 20 * time.Minute
)

// never: poorten van beheer en databases gaan nooit open, ook niet als ze aan een gameserver zijn toegewezen.
var never = map[int]bool{22: true, 2019: true, 2375: true, 2376: true, 3306: true, 5432: true, 6379: true}

// Config van de Service.
type Config struct {
	File string
	// ID maakt de omschrijving in de router uniek per node (NODE_DOMAIN).
	ID string
	// Desired geeft de poorten bij deze instellingen.
	Desired func(Settings) []Port
	// LanIP: het eigen adres in het lokale netwerk.
	LanIP func() string
	// Block: extra poorten die nooit open mogen (de daemon-API).
	Block []int
	// Discover vervangt het zoeken naar de router (tests).
	Discover func(ctx context.Context, lan string) (Gateway, error)
	Interval time.Duration
	Log      *slog.Logger
}

// Service houdt de router gelijk aan de instellingen.
type Service struct {
	cfg   Config
	desc  string
	block map[int]bool
	kick  chan struct{}

	run sync.Mutex // één ronde tegelijk

	mu       sync.Mutex
	settings Settings
	owned    map[key]owned
	status   Status
}

type file struct {
	Settings Settings `json:"settings"`
	Owned    []owned  `json:"owned"`
}

// New laadt de bewaarde instellingen.
func New(cfg Config) (*Service, error) {
	if cfg.Discover == nil {
		cfg.Discover = Discover
	}
	if cfg.Interval == 0 {
		cfg.Interval = 15 * time.Second
	}
	sum := sha256.Sum256([]byte(cfg.ID))
	s := &Service{cfg: cfg, desc: "Harbor Panel " + hex.EncodeToString(sum[:4]), block: map[int]bool{}, kick: make(chan struct{}, 1), owned: map[key]owned{}}
	for p := range never {
		s.block[p] = true
	}
	for _, p := range cfg.Block {
		s.block[p] = true
	}
	b, err := os.ReadFile(cfg.File)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err == nil {
		var f file
		if err := json.Unmarshal(b, &f); err != nil {
			return nil, err
		}
		s.settings = f.Settings
		for _, o := range f.Owned {
			s.owned[key{o.Proto, o.Port}] = o
		}
	}
	s.status.State = "off"
	if s.settings.Enabled {
		s.status.State = "working"
	}
	return s, nil
}

// save schrijft de staat (mu vast).
func (s *Service) save() error {
	f := file{Settings: s.settings, Owned: make([]owned, 0, len(s.owned))}
	for _, o := range s.owned {
		f.Owned = append(f.Owned, o)
	}
	sort.Slice(f.Owned, func(i, j int) bool {
		a, b := f.Owned[i], f.Owned[j]
		return a.Port < b.Port || (a.Port == b.Port && a.Proto < b.Proto)
	})
	b, err := json.Marshal(f)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(s.cfg.File), 0o755); err != nil {
		return err
	}
	tmp := s.cfg.File + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.cfg.File)
}

// Set bewaart de instellingen en start een ronde op de achtergrond.
func (s *Service) Set(v Settings) (Status, error) {
	s.mu.Lock()
	old := s.settings
	s.settings = v
	if err := s.save(); err != nil {
		s.settings = old
		s.mu.Unlock()
		return Status{}, err
	}
	s.status.State, s.status.Error = "working", ""
	if !v.Enabled && len(s.owned) == 0 {
		s.status = Status{State: "off"}
	}
	s.mu.Unlock()
	select {
	case s.kick <- struct{}{}:
	default:
	}
	return s.Status(), nil
}

// Status geeft de laatste uitkomst.
func (s *Service) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.status
	st.Settings = s.settings
	st.Ports = append([]PortStatus{}, st.Ports...)
	if !s.settings.Enabled {
		st.Leftover = len(s.owned)
	}
	return st
}

// Loop draait tot stop dichtgaat: direct na een wijziging, en anders zodra de poorten wijzigen of elke 5 minuten.
func (s *Service) Loop(stop <-chan struct{}) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		select {
		case <-stop:
			cancel()
		case <-ctx.Done():
		}
	}()
	t := time.NewTicker(s.cfg.Interval)
	defer t.Stop()
	var last time.Time
	lastPorts := ""
	for {
		s.mu.Lock()
		set, open := s.settings, len(s.owned)
		s.mu.Unlock()
		if set.Enabled || open > 0 {
			b, _ := json.Marshal(struct {
				S Settings
				P []Port
			}{set, s.want(set)})
			if string(b) != lastPorts || time.Since(last) > 20*s.cfg.Interval {
				last, lastPorts = time.Now(), string(b)
				s.Reconcile(ctx)
			}
		}
		select {
		case <-stop:
			return
		case <-t.C:
		case <-s.kick:
			lastPorts = ""
		}
	}
}

func (s *Service) want(set Settings) []Port {
	if !set.Enabled {
		return nil
	}
	var out []Port
	seen := map[key]bool{}
	for _, p := range s.cfg.Desired(set) {
		k := key{p.Proto, p.Port}
		if seen[k] || s.block[p.Port] || p.Port < 1 || p.Port > 65535 {
			continue
		}
		seen[k] = true
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Port < out[j].Port || (out[i].Port == out[j].Port && out[i].Proto < out[j].Proto)
	})
	return out
}

// Reconcile doet één ronde: ontbrekende poorten openen, aflopende verlengen en overbodige eigen regels sluiten.
func (s *Service) Reconcile(ctx context.Context) {
	s.run.Lock()
	defer s.run.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	s.mu.Lock()
	set := s.settings
	nOwned := len(s.owned)
	s.mu.Unlock()
	if !set.Enabled && nOwned == 0 {
		s.finish(set, Status{State: "off"})
		return
	}
	lan := s.cfg.LanIP()
	st := Status{State: "ok", LanIP: lan}
	a, err := netip.ParseAddr(lan)
	if err != nil {
		st.State, st.Error = "error", "the local IP address of this node is unknown"
		s.finish(set, st)
		return
	}
	if !a.IsPrivate() {
		// Publiek adres: er zit geen router tussen, of die is niet van ons (VPS).
		st.State = "public_ip"
		s.finish(set, st)
		return
	}
	gw, err := s.cfg.Discover(ctx, lan)
	if err != nil {
		st.State, st.Error = "error", err.Error()
		if errors.Is(err, ErrNoGateway) {
			st.State, st.Error = "no_gateway", ""
		}
		for _, p := range s.want(set) {
			st.Ports = append(st.Ports, PortStatus{Port: p, State: "pending"})
		}
		s.finish(set, st)
		return
	}
	st.Gateway = gw.Address()
	if ext, err := gw.ExternalIP(ctx); err == nil {
		st.ExternalIP = ext
		if e, err := netip.ParseAddr(ext); err == nil {
			st.DoubleNAT = !publicAddr(e)
		}
	}
	want := s.want(set)
	keep := map[key]bool{}
	for _, p := range want {
		keep[key{p.Proto, p.Port}] = true
	}
	s.closeUnwanted(ctx, gw, keep)
	for _, p := range want {
		state, err := s.open(ctx, gw, p, lan)
		ps := PortStatus{Port: p, State: state}
		if err != nil {
			ps.Error = err.Error()
		}
		st.Ports = append(st.Ports, ps)
	}
	s.finish(set, st)
}

var cgnat = netip.MustParsePrefix("100.64.0.0/10")

func publicAddr(a netip.Addr) bool {
	return a.IsGlobalUnicast() && !a.IsPrivate() && !cgnat.Contains(a)
}

func (s *Service) finish(set Settings, st Status) {
	now := time.Now().UTC()
	st.CheckedAt = &now
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.settings.Enabled {
		if len(s.owned) == 0 {
			st = Status{State: "off", CheckedAt: &now}
		}
	}
	if s.settings != set {
		// Tijdens de ronde gewijzigd: de volgende ronde is al aangevraagd.
		st.State, st.Error = "working", ""
	}
	s.status = st
	if err := s.save(); err != nil && s.cfg.Log != nil {
		s.cfg.Log.Warn("upnp: saving the state failed", "err", err)
	}
}

func (s *Service) closeUnwanted(ctx context.Context, gw Gateway, keep map[key]bool) {
	s.mu.Lock()
	var drop []owned
	for k, o := range s.owned {
		if !keep[k] {
			drop = append(drop, o)
		}
	}
	s.mu.Unlock()
	for _, o := range drop {
		e, err := gw.Get(ctx, o.Proto, o.Port)
		// Alleen weghalen als de regel aantoonbaar nog van ons is; een overgenomen poort laten we met rust. Kan de router
		// regels niet opvragen, dan vertrouwen we onze eigen boekhouding.
		if err == nil && (e == nil || e.Description != s.desc) {
			s.forget(o)
			continue
		}
		if err != nil && !lookupUnsupported(err) {
			s.warn("looking up a port failed", o, err)
			continue
		}
		if err := gw.Delete(ctx, o.Proto, o.Port); err != nil {
			s.warn("closing a port failed", o, err)
			continue
		}
		s.forget(o)
	}
}

func lookupUnsupported(err error) bool {
	c := faultCode(err)
	return c == codeInvalidAction || c == codeActionFailed || c == 602
}

func (s *Service) warn(msg string, o owned, err error) {
	if s.cfg.Log != nil {
		s.cfg.Log.Warn("upnp: "+msg, "port", o.Port, "proto", o.Proto, "err", err)
	}
}

func (s *Service) forget(o owned) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.owned, key{o.Proto, o.Port})
}

func (s *Service) open(ctx context.Context, gw Gateway, p Port, lan string) (string, error) {
	k := key{p.Proto, p.Port}
	e, err := gw.Get(ctx, p.Proto, p.Port)
	if err != nil && !lookupUnsupported(err) {
		return "error", err
	}
	s.mu.Lock()
	o, mine := s.owned[k]
	s.mu.Unlock()
	if e != nil && e.Description != s.desc {
		if mine {
			s.forget(o)
		}
		if e.Client == lan && e.Port == p.Port {
			return "open", nil // handmatig doorgestuurd: goed zo, niet van ons
		}
		return "conflict", nil
	}
	if e != nil && e.Client == lan && e.Port == p.Port && mine && time.Since(o.Added) < renewAfter {
		return "open", nil
	}
	if e != nil && (e.Client != lan || e.Port != p.Port) {
		// Onze eigen regel met een oud adres (DHCP).
		if err := gw.Delete(ctx, p.Proto, p.Port); err != nil {
			return "error", err
		}
	}
	// Eerst opschrijven, dan openen: na een crash weten we dat we de regel nog moeten sluiten.
	s.mu.Lock()
	s.owned[k] = owned{Port: p.Port, Proto: p.Proto, Client: lan, Added: time.Now().UTC()}
	serr := s.save()
	s.mu.Unlock()
	if serr != nil {
		return "error", serr
	}
	err = gw.Add(ctx, p.Proto, p.Port, lan, s.desc, leaseTime)
	if faultCode(err) == codeOnlyPermanent {
		err = gw.Add(ctx, p.Proto, p.Port, lan, s.desc, 0)
	}
	if err != nil {
		if faultCode(err) != 0 && !mine {
			s.forget(owned{Port: p.Port, Proto: p.Proto}) // duidelijk geweigerd: er staat niets van ons
		}
		if faultCode(err) == codeConflict {
			return "conflict", nil
		}
		return "error", err
	}
	return "open", nil
}
