// Package egress beperkt uitgaand verkeer van de containers van de daemon (security-review punt 4).
//
// Elk netwerk dat de daemon maakt (panel-site-<uuid>, panel-net-<proxy>) krijgt een subnet uit
// de netwerkpool (DOCKER_NETWORK_POOL). Verkeer met een bronadres uit die pool gaat via een eigen
// iptables-keten PANEL-EGRESS-<instance>, die vanuit DOCKER-USER (doorgestuurd verkeer: LAN,
// andere containers) en INPUT (de host zelf: SFTP, de daemon-poort, ...) wordt aangeroepen:
//
//   - antwoorden op bestaande verbindingen (RELATED,ESTABLISHED): door;
//   - verbindingen naar een gepubliceerde poort (conntrack DNAT, ook via het IP van de host:
//     zo bereikt een Velocity-proxy de allocation van een backend): door, zoals van buitenaf;
//   - verkeer binnen de pool (de server en Caddy/MariaDB op zijn eigen netwerk): door; de
//     isolatie tussen netwerken doet Docker zelf daarna (DOCKER-ISOLATION);
//   - DNS (53/udp en 53/tcp) naar elk adres: door (de ingebouwde resolver van Docker stuurt
//     vragen soms vanuit de container naar de resolver van de host of het LAN);
//   - Config.Allow en tijdelijke regels (AllowTemp, voor de S3-host van een restic-backup of
//     een externe databasehost): door;
//   - al het andere naar een adres van de host zelf, of naar privé-, CGNAT- en link-local
//     bereiken (10/8, 172.16/12, 192.168/16, 100.64/10, 169.254/16): REJECT;
//   - de rest (internet): door.
//
// "Door" is RETURN: Docker's eigen regels beslissen daarna zoals voorheen. De keten wordt
// atomisch vervangen met iptables-restore --noflush; de sprongen staan bovenaan DOCKER-USER en
// INPUT en matchen alleen -s <pool>, dus andere containers (compose-stack, ntp-pool, ...) en de
// host zelf merken er niets van. Alleen IPv4: de netwerken van de daemon hebben geen IPv6.
package egress

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"panel/daemon/internal/metrics"
)

// Blocked zijn de bestemmingen die (naast de adressen van de host) geweigerd worden.
var Blocked = []netip.Prefix{
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("169.254.0.0/16"),
}

// IsBlocked meldt of het filter verkeer naar ip weigert (los van de adressen van de host).
func IsBlocked(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsLoopback() || slices.ContainsFunc(Blocked, func(p netip.Prefix) bool { return p.Contains(ip) })
}

// Parents zijn de ketens die naar de eigen keten springen.
var Parents = []string{"DOCKER-USER", "INPUT"}

// Config van het filter.
type Config struct {
	// Enabled: false = het filter staat uit (een eerder gezette keten wordt opgeruimd).
	Enabled bool
	// Pool: het bronbereik (de netwerkpool van de daemon).
	Pool netip.Prefix
	// Allow: bestemmingen die wél bereikbaar zijn (bijvoorbeeld een S3- of databasehost op het LAN).
	Allow []netip.Prefix
	// Instance (PANEL_INSTANCE) bepaalt de naam van de keten.
	Instance string
}

// Runner voert een commando uit met stdin en geeft de gecombineerde uitvoer.
type Runner func(ctx context.Context, stdin string, name string, args ...string) (string, error)

// ExecRunner is de echte Runner.
func ExecRunner(ctx context.Context, stdin string, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()
	if err != nil {
		return out.String(), fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(out.String()))
	}
	return out.String(), nil
}

var reChainChar = regexp.MustCompile(`[^A-Za-z0-9_-]`)

// ChainName is de naam van de eigen keten (iptables staat maximaal 28 tekens toe).
func ChainName(instance string) string {
	n := "PANEL-EGRESS-" + reChainChar.ReplaceAllString(instance, "_")
	if len(n) > 28 {
		n = n[:28]
	}
	return n
}

type temp struct {
	src netip.Prefix
	dst netip.Addr
	// port 0 = alle poorten; anders tcp.
	port uint16
}

// Firewall beheert de keten.
type Firewall struct {
	cfg   Config
	chain string
	run   Runner
	log   *slog.Logger

	mu    sync.Mutex
	temps map[int]temp
	only  map[int]only
	next  int
}

// only: src mag uitsluitend naar dsts (tcp) en naar adressen binnen de pool (RestrictTemp).
type only struct {
	src  netip.Prefix
	dsts []netip.AddrPort
}

// New maakt een filter; run nil = ExecRunner.
func New(cfg Config, run Runner, log *slog.Logger) *Firewall {
	if run == nil {
		run = ExecRunner
	}
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	cfg.Pool = cfg.Pool.Masked()
	return &Firewall{cfg: cfg, chain: ChainName(cfg.Instance), run: run, log: log, temps: map[int]temp{}, only: map[int]only{}}
}

// Chain is de naam van de keten.
func (f *Firewall) Chain() string { return f.chain }

// Enabled meldt of het filter aan staat.
func (f *Firewall) Enabled() bool { return f.cfg.Enabled }

// ErrNoPool: zonder netwerkpool (DOCKER_NETWORK_POOL=docker) is er geen bronbereik om op te filteren.
var ErrNoPool = errors.New("egress filter needs a network pool (DOCKER_NETWORK_POOL is \"docker\")")

// Restore geeft de invoer voor iptables-restore --noflush die de keten (opnieuw) vult.
func (f *Firewall) Restore() string {
	f.mu.Lock()
	temps := make([]temp, 0, len(f.temps))
	keys := make([]int, 0, len(f.temps))
	for k := range f.temps {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		temps = append(temps, f.temps[k])
	}
	okeys := make([]int, 0, len(f.only))
	for k := range f.only {
		okeys = append(okeys, k)
	}
	slices.Sort(okeys)
	onlys := make([]only, 0, len(okeys))
	for _, k := range okeys {
		onlys = append(onlys, f.only[k])
	}
	f.mu.Unlock()
	c := f.chain
	reject := "-j REJECT --reject-with icmp-admin-prohibited"
	var b strings.Builder
	b.WriteString("*filter\n")
	fmt.Fprintf(&b, ":%s - [0:0]\n", c)
	fmt.Fprintf(&b, "-A %s -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN\n", c)
	// Beperkte bronnen (RestrictTemp) vóór alle andere regels: alleen de opgegeven bestemmingen en de eigen pool
	// (geen DNS, geen gepubliceerde poorten, geen internet).
	for _, o := range onlys {
		for _, d := range o.dsts {
			fmt.Fprintf(&b, "-A %s -s %s -d %s/32 -p tcp -m tcp --dport %d -j RETURN\n", c, o.src, d.Addr(), d.Port())
		}
		fmt.Fprintf(&b, "-A %s -s %s -d %s -m addrtype ! --dst-type LOCAL -j RETURN\n", c, o.src, f.cfg.Pool)
		fmt.Fprintf(&b, "-A %s -s %s %s\n", c, o.src, reject)
	}
	fmt.Fprintf(&b, "-A %s -m conntrack --ctstate DNAT -j RETURN\n", c)
	fmt.Fprintf(&b, "-A %s -d %s -m addrtype ! --dst-type LOCAL -j RETURN\n", c, f.cfg.Pool)
	fmt.Fprintf(&b, "-A %s -p udp -m udp --dport 53 -j RETURN\n", c)
	fmt.Fprintf(&b, "-A %s -p tcp -m tcp --dport 53 -j RETURN\n", c)
	for _, a := range f.cfg.Allow {
		fmt.Fprintf(&b, "-A %s -d %s -j RETURN\n", c, a.Masked())
	}
	for _, t := range temps {
		if t.port == 0 {
			fmt.Fprintf(&b, "-A %s -s %s -d %s/32 -j RETURN\n", c, t.src, t.dst)
		} else {
			fmt.Fprintf(&b, "-A %s -s %s -d %s/32 -p tcp -m tcp --dport %d -j RETURN\n", c, t.src, t.dst, t.port)
		}
	}
	fmt.Fprintf(&b, "-A %s -m addrtype --dst-type LOCAL %s\n", c, reject)
	for _, p := range Blocked {
		fmt.Fprintf(&b, "-A %s -d %s %s\n", c, p, reject)
	}
	b.WriteString("COMMIT\n")
	return b.String()
}

func (f *Firewall) jumpArgs(parent string) []string {
	return []string{parent, "-s", f.cfg.Pool.String(), "-j", f.chain}
}

func (f *Firewall) ipt(ctx context.Context, args ...string) (string, error) {
	return f.run(ctx, "", "iptables", append([]string{"-w", "5"}, args...)...)
}

// Apply zet de keten en de sprongen (idempotent; ook om na een herstart van Docker of een
// firewall-reload te herstellen). Staat het filter uit, dan ruimt Apply een oude keten op.
func (f *Firewall) Apply(ctx context.Context) error {
	if !f.cfg.Enabled {
		return f.Remove(ctx)
	}
	if !f.cfg.Pool.IsValid() {
		return ErrNoPool
	}
	if !f.cfg.Pool.Addr().Is4() {
		return fmt.Errorf("egress filter: pool %s is not IPv4", f.cfg.Pool)
	}
	if _, err := f.run(ctx, f.Restore(), "iptables-restore", "-w", "5", "--noflush"); err != nil {
		return err
	}
	var errs []error
	for _, p := range Parents {
		if _, err := f.ipt(ctx, append([]string{"-C"}, f.jumpArgs(p)...)...); err == nil {
			continue
		}
		args := f.jumpArgs(p)
		args = append([]string{"-I", args[0], "1"}, args[1:]...)
		if _, err := f.ipt(ctx, args...); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// Remove haalt de sprongen en de keten weg (wat er niet is, is geen fout).
func (f *Firewall) Remove(ctx context.Context) error {
	if !f.cfg.Pool.IsValid() {
		return nil
	}
	for _, p := range Parents {
		for i := 0; i < 16; i++ { // dubbele sprongen (bijvoorbeeld na een handmatige -I) ook weg
			if _, err := f.ipt(ctx, append([]string{"-D"}, f.jumpArgs(p)...)...); err != nil {
				break
			}
		}
	}
	if _, err := f.ipt(ctx, "-F", f.chain); err != nil {
		return nil // keten bestaat niet
	}
	_, err := f.ipt(ctx, "-X", f.chain)
	return err
}

// Present meldt of de sprongen er (nog) zijn.
func (f *Firewall) Present(ctx context.Context) bool {
	for _, p := range Parents {
		if _, err := f.ipt(ctx, append([]string{"-C"}, f.jumpArgs(p)...)...); err != nil {
			return false
		}
	}
	return true
}

// AllowTemp staat verkeer van src naar dst (tcp-poort dst.Port(), 0 = alles) toe tot release
// wordt aangeroepen. Met het filter uit, of voor een bestemming die het filter niet weigert, is
// het een no-op.
func (f *Firewall) AllowTemp(ctx context.Context, src netip.Prefix, dst netip.AddrPort) (func(), error) {
	if !f.cfg.Enabled || !f.cfg.Pool.IsValid() || !IsBlocked(dst.Addr()) && !dst.Addr().IsUnspecified() {
		return func() {}, nil
	}
	if !src.IsValid() {
		src = f.cfg.Pool
	}
	f.mu.Lock()
	id := f.next
	f.next++
	f.temps[id] = temp{src: src.Masked(), dst: dst.Addr().Unmap(), port: dst.Port()}
	f.mu.Unlock()
	if err := f.Apply(ctx); err != nil {
		f.mu.Lock()
		delete(f.temps, id)
		f.mu.Unlock()
		return func() {}, err
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			f.mu.Lock()
			delete(f.temps, id)
			f.mu.Unlock()
			rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if err := f.Apply(rctx); err != nil {
				f.log.Warn("egress filter: removing temporary rule failed", "err", err)
			}
		})
	}, nil
}

// ErrNotRestricted: het filter staat uit (of er is geen pool), dus RestrictTemp kan niets beperken.
var ErrNotRestricted = errors.New("egress filter is off: traffic cannot be restricted")

// RestrictTemp beperkt verkeer van src (een subnet uit de pool) tot de tcp-bestemmingen dsts en adressen binnen de
// pool, tot release wordt aangeroepen. Met het filter uit: ErrNotRestricted (en een no-op release).
func (f *Firewall) RestrictTemp(ctx context.Context, src netip.Prefix, dsts []netip.AddrPort) (func(), error) {
	if !f.cfg.Enabled || !f.cfg.Pool.IsValid() {
		return func() {}, ErrNotRestricted
	}
	src = src.Masked()
	if !src.IsValid() || !f.cfg.Pool.Contains(src.Addr()) || src.Bits() < f.cfg.Pool.Bits() {
		return func() {}, fmt.Errorf("egress filter: %s is not inside the pool %s", src, f.cfg.Pool)
	}
	list := make([]netip.AddrPort, 0, len(dsts))
	for _, d := range dsts {
		if d.Addr().Unmap().Is4() && d.Port() != 0 {
			list = append(list, netip.AddrPortFrom(d.Addr().Unmap(), d.Port()))
		}
	}
	f.mu.Lock()
	id := f.next
	f.next++
	f.only[id] = only{src: src, dsts: list}
	f.mu.Unlock()
	if err := f.Apply(ctx); err != nil {
		f.mu.Lock()
		delete(f.only, id)
		f.mu.Unlock()
		return func() {}, err
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			f.mu.Lock()
			delete(f.only, id)
			f.mu.Unlock()
			rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if err := f.Apply(rctx); err != nil {
				f.log.Warn("egress filter: removing restriction failed", "err", err)
			}
		})
	}, nil
}

// Watch controleert elke interval of de sprongen er nog zijn (Docker of een firewall-reload
// kan ze weghalen) en zet het filter dan opnieuw; tot ctx klaar is. Roep eerst Apply aan.
func (f *Firewall) Watch(ctx context.Context, interval time.Duration) {
	if !f.cfg.Enabled || interval <= 0 {
		return
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		if !f.Present(cctx) {
			f.log.Warn("egress filter jumps missing; re-applying", "chain", f.chain)
			metrics.EgressReapplied.Add(1)
			err := f.Apply(cctx)
			if ctx.Err() == nil {
				metrics.Egress(err)
			}
			if err != nil && ctx.Err() == nil {
				f.log.Warn("egress filter not applied", "chain", f.chain, "err", err)
			}
		}
		cancel()
	}
}

// ParseAllow leest een kommagescheiden lijst van IPv4-adressen of -prefixen.
func ParseAllow(s string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		var p netip.Prefix
		var err error
		if strings.Contains(part, "/") {
			p, err = netip.ParsePrefix(part)
		} else {
			var a netip.Addr
			if a, err = netip.ParseAddr(part); err == nil {
				p = netip.PrefixFrom(a, a.BitLen())
			}
		}
		if err != nil || !p.Addr().Is4() {
			return nil, fmt.Errorf("invalid IPv4 address or prefix %q", part)
		}
		out = append(out, p.Masked())
	}
	return out, nil
}
