package mail

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/netip"
	"net/smtp"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Beveiliging van de mailstack (docs/mail.md): uitgaande limieten per mailbox (Rspamd-map), de allow/deny-lijst van
// postscreen en de relay-host (smarthost) van Postfix. De daemon schrijft alleen bestanden met docker exec (tee + mv)
// en herlaadt Postfix als er iets veranderde; alle invoer wordt vooraf strikt gecontroleerd.

const (
	// RateLimitMap: uitgaande limieten in panel-rspamd (DKIM-map, Rspamd leest hem zelf opnieuw in).
	RateLimitMap = "ratelimit.map"
	// PostfixPanelDir: bestanden van het panel in het spoolvolume van panel-postfix (blijven bij een nieuwe container).
	PostfixPanelDir = "/var/spool/postfix/panel"
	// PostscreenFile: cidr-tabel van postscreen_access_list (main.cf).
	PostscreenFile = PostfixPanelDir + "/postscreen_access.cidr"
	// RelayTransportFile: één regel `panelrelay:[host]:poort` of `panelrelays:[host]:poort` (de entrypoint past hem toe).
	RelayTransportFile = PostfixPanelDir + "/relay_transport"
	// RelayPasswdFile: texthash `[host]:poort gebruiker:wachtwoord` (root, 0600).
	RelayPasswdFile = PostfixPanelDir + "/relay_passwd"

	maxRateLimit = 1_000_000
)

// RateLimitPair is een limiet per uur en per dag (0 = geen limiet).
type RateLimitPair struct {
	Hour int `json:"hour"`
	Day  int `json:"day"`
}

// RateLimit is de limiet van één mailbox.
type RateLimit struct {
	Address string `json:"address"`
	Hour    int    `json:"hour"`
	Day     int    `json:"day"`
}

func validLimit(n int) bool { return n >= 0 && n <= maxRateLimit }

// RenderRateLimitMap maakt ratelimit.map: `__default__ <uur>:<dag>` en per mailbox `<adres> <uur>:<dag>`.
func RenderRateLimitMap(def *RateLimitPair, items []RateLimit) (string, error) {
	var b strings.Builder
	b.WriteString("# managed by panel-daemon: <address> <per hour>:<per day> (0 = no limit)\n")
	if def != nil {
		if !validLimit(def.Hour) || !validLimit(def.Day) {
			return "", fmt.Errorf("%w: default limit", ErrInvalid)
		}
		fmt.Fprintf(&b, "__default__ %d:%d\n", def.Hour, def.Day)
	}
	seen := map[string]RateLimit{}
	for _, it := range items {
		a := lower(it.Address)
		if !ValidAddress(a) || !validLimit(it.Hour) || !validLimit(it.Day) {
			return "", fmt.Errorf("%w: rate limit %q", ErrInvalid, it.Address)
		}
		it.Address = a
		seen[a] = it
	}
	keys := make([]string, 0, len(seen))
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		fmt.Fprintf(&b, "%s %d:%d\n", k, seen[k].Hour, seen[k].Day)
	}
	return b.String(), nil
}

// PutRateLimits vervangt de uitgaande limieten (alleen schrijven als er iets verandert).
func (s *Service) PutRateLimits(ctx context.Context, def *RateLimitPair, items []RateLimit) error {
	if len(items) > 200000 {
		return fmt.Errorf("%w: too many entries", ErrInvalid)
	}
	content, err := RenderRateLimitMap(def, items)
	if err != nil {
		return err
	}
	s.dkimMu.Lock()
	defer s.dkimMu.Unlock()
	if cur, err := s.exec(ctx, s.cfg.Rspamd, nil, "cat", "--", s.cfg.DKIMDir+"/"+RateLimitMap); err == nil && cur == content {
		return nil
	}
	return s.writeFile(ctx, RateLimitMap, []byte(content))
}

// ParseCIDR accepteert een IP of CIDR en geeft de genormaliseerde prefix (IPv4-in-IPv6 wordt IPv4).
func ParseCIDR(v string) (netip.Prefix, error) {
	v = strings.TrimSpace(v)
	if v == "" || len(v) > 64 {
		return netip.Prefix{}, fmt.Errorf("%w: empty address", ErrInvalid)
	}
	if strings.Contains(v, "/") {
		p, err := netip.ParsePrefix(v)
		if err != nil {
			return netip.Prefix{}, fmt.Errorf("%w: %q is not a CIDR", ErrInvalid, v)
		}
		if p.Addr().Is4In6() {
			p = netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96)
		}
		return p.Masked(), nil
	}
	a, err := netip.ParseAddr(v)
	if err != nil || a.Zone() != "" {
		return netip.Prefix{}, fmt.Errorf("%w: %q is not an IP address", ErrInvalid, v)
	}
	a = a.Unmap()
	return netip.PrefixFrom(a, a.BitLen()), nil
}

// RenderPostscreen maakt de cidr-tabel van postscreen: eerst deny (reject), dan allow (permit); postscreen stopt bij de
// eerste regel die past, dus een adres op beide lijsten wordt geweigerd.
func RenderPostscreen(allow, deny []string) (string, error) {
	var b strings.Builder
	b.WriteString("# managed by panel-daemon: postscreen allow/deny list (Admin > Mail > Security)\n")
	for _, list := range []struct {
		items  []string
		action string
	}{{deny, "reject"}, {allow, "permit"}} {
		seen := map[netip.Prefix]bool{}
		var out []netip.Prefix
		for _, v := range list.items {
			p, err := ParseCIDR(v)
			if err != nil {
				return "", err
			}
			if !seen[p] {
				seen[p] = true
				out = append(out, p)
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].String() < out[j].String() })
		for _, p := range out {
			b.WriteString(p.String() + " " + list.action + "\n")
		}
	}
	return b.String(), nil
}

// writePostfixFile schrijft path in panel-postfix (tee naar .tmp, chmod, chown root, mv). Alleen in PostfixPanelDir.
func (s *Service) writePostfixFile(ctx context.Context, dst string, content []byte, mode string) error {
	if path.Dir(dst) != PostfixPanelDir {
		return fmt.Errorf("%w: %s", ErrInvalid, dst)
	}
	tmp := dst + ".tmp"
	if _, err := s.exec(ctx, s.cfg.Postfix, nil, "mkdir", "-p", "--", PostfixPanelDir); err != nil {
		return err
	}
	// Eerst een leeg bestand met de juiste rechten, dan pas de inhoud (het wachtwoord staat nooit even leesbaar).
	if _, err := s.exec(ctx, s.cfg.Postfix, nil, "install", "-m", mode, "-o", "root", "-g", "root", "/dev/null", tmp); err != nil {
		return err
	}
	cleanup := func() { _, _ = s.exec(context.WithoutCancel(ctx), s.cfg.Postfix, nil, "rm", "-f", "--", tmp) }
	if _, err := s.exec(ctx, s.cfg.Postfix, strings.NewReader(string(content)), "tee", "--", tmp); err != nil {
		cleanup()
		return err
	}
	if _, err := s.exec(ctx, s.cfg.Postfix, nil, "mv", "-f", "--", tmp, dst); err != nil {
		cleanup()
		return err
	}
	return nil
}

// PutPostscreen vervangt de allow/deny-lijst van postscreen en herlaadt Postfix als hij veranderde.
func (s *Service) PutPostscreen(ctx context.Context, allow, deny []string) error {
	if len(allow)+len(deny) > 10000 {
		return fmt.Errorf("%w: too many entries", ErrInvalid)
	}
	content, err := RenderPostscreen(allow, deny)
	if err != nil {
		return err
	}
	s.secMu.Lock()
	defer s.secMu.Unlock()
	if cur, err := s.exec(ctx, s.cfg.Postfix, nil, "cat", "--", PostscreenFile); err == nil && cur == content {
		return nil
	}
	if err := s.writePostfixFile(ctx, PostscreenFile, []byte(content), "0644"); err != nil {
		return err
	}
	_, err = s.exec(ctx, s.cfg.Postfix, nil, "postfix", "reload")
	return err
}

// Relay is de relay-host (smarthost) voor alle uitgaande mail.
type Relay struct {
	Enabled bool   `json:"enabled"`
	Host    string `json:"host"`
	Port    int    `json:"port"`
	// Security: starttls (STARTTLS verplicht) of tls (TLS vanaf het begin, meestal poort 465).
	Security string `json:"security"`
	Username string `json:"username"`
	Password string `json:"password"`
}

var reRelayHost = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

func validCred(v string, allowColon bool) bool {
	if len(v) > 256 || strings.TrimSpace(v) != v {
		return false
	}
	for _, r := range v {
		if r < 0x20 || r == 0x7f || (!allowColon && r == ':') {
			return false
		}
	}
	return true
}

// Validate controleert een relay (alleen als hij aan staat; uit = geen velden nodig).
func (r *Relay) Validate() error {
	if !r.Enabled {
		return nil
	}
	r.Host = normHost(r.Host)
	if len(r.Host) > 253 || !reRelayHost.MatchString(r.Host) {
		return fmt.Errorf("%w: relay host must be a host name (the certificate is checked against it)", ErrInvalid)
	}
	if r.Port < 1 || r.Port > 65535 {
		return fmt.Errorf("%w: relay port", ErrInvalid)
	}
	if r.Security != "starttls" && r.Security != "tls" {
		return fmt.Errorf("%w: relay security must be starttls or tls", ErrInvalid)
	}
	if !validCred(r.Username, false) || !validCred(r.Password, true) || (r.Username == "") != (r.Password == "") {
		return fmt.Errorf("%w: relay username/password (no control characters, no ':' in the username, both or neither)", ErrInvalid)
	}
	return nil
}

// relayFiles geeft de inhoud van relay_transport en relay_passwd.
func relayFiles(r Relay) (transport, passwd string) {
	if !r.Enabled {
		return "", ""
	}
	svc := "panelrelay"
	if r.Security == "tls" {
		svc = "panelrelays"
	}
	next := "[" + r.Host + "]:" + strconv.Itoa(r.Port)
	transport = svc + ":" + next + "\n"
	if r.Username != "" {
		passwd = next + " " + r.Username + ":" + r.Password + "\n"
	}
	return transport, passwd
}

// PutRelay zet de relay-host (of haalt hem weg) en herlaadt Postfix als er iets veranderde.
func (s *Service) PutRelay(ctx context.Context, r Relay) error {
	if err := r.Validate(); err != nil {
		return err
	}
	transport, passwd := relayFiles(r)
	s.secMu.Lock()
	defer s.secMu.Unlock()
	curT, errT := s.exec(ctx, s.cfg.Postfix, nil, "cat", "--", RelayTransportFile)
	curP, errP := s.exec(ctx, s.cfg.Postfix, nil, "cat", "--", RelayPasswdFile)
	curDT, _ := s.exec(ctx, s.cfg.Postfix, nil, "postconf", "-h", "default_transport")
	want := strings.TrimSpace(transport)
	if want == "" {
		want = "smtp"
	}
	if errT == nil && errP == nil && curT == transport && curP == passwd && strings.TrimSpace(curDT) == want {
		return nil
	}
	if err := s.writePostfixFile(ctx, RelayPasswdFile, []byte(passwd), "0600"); err != nil {
		return err
	}
	if err := s.writePostfixFile(ctx, RelayTransportFile, []byte(transport), "0644"); err != nil {
		return err
	}
	if transport == "" {
		if _, err := s.exec(ctx, s.cfg.Postfix, nil, "postconf", "-X", "default_transport"); err != nil {
			return err
		}
	} else if _, err := s.exec(ctx, s.cfg.Postfix, nil, "postconf", "-e", "default_transport = "+strings.TrimSpace(transport)); err != nil {
		return err
	}
	_, err := s.exec(ctx, s.cfg.Postfix, nil, "postfix", "reload")
	return err
}

// RelayTestResult is de uitkomst van een proefverbinding met de relay-host.
type RelayTestResult struct {
	OK bool `json:"ok"`
	// Stage waar het misging (of het laatste gelukte): connect, tls, auth, done.
	Stage  string `json:"stage"`
	Banner string `json:"banner,omitempty"`
	Error  string `json:"error,omitempty"`
}

// RelayTester: injecteerbaar voor tests (nil-velden = echte netwerk/CA's).
type RelayTester struct {
	Dial    func(ctx context.Context, network, addr string) (net.Conn, error)
	RootCAs *x509.CertPool
}

// TestRelay maakt een proefverbinding vanaf deze machine: TLS (met certificaatcontrole op de hostnaam), EHLO en, als er
// een gebruiker is, AUTH. Er wordt niets verstuurd.
func (s *Service) TestRelay(ctx context.Context, r Relay) (RelayTestResult, error) {
	r.Enabled = true
	if err := r.Validate(); err != nil {
		return RelayTestResult{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	dial := s.RelayTest.Dial
	if dial == nil {
		d := &net.Dialer{Timeout: 10 * time.Second}
		dial = d.DialContext
	}
	res := RelayTestResult{Stage: "connect"}
	addr := net.JoinHostPort(r.Host, strconv.Itoa(r.Port))
	raw, err := dial(ctx, "tcp", addr)
	if err != nil {
		res.Error = err.Error()
		return res, nil
	}
	defer raw.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = raw.SetDeadline(dl)
	}
	tcfg := &tls.Config{ServerName: r.Host, MinVersion: tls.VersionTLS12, RootCAs: s.RelayTest.RootCAs}
	var conn net.Conn = raw
	if r.Security == "tls" {
		res.Stage = "tls"
		tc := tls.Client(raw, tcfg)
		if err := tc.HandshakeContext(ctx); err != nil {
			res.Error = err.Error()
			return res, nil
		}
		conn = tc
	}
	res.Stage = "connect"
	c, err := smtp.NewClient(conn, r.Host)
	if err != nil {
		res.Error = clip(err.Error(), 300)
		return res, nil
	}
	defer c.Close()
	name := s.Hostname()
	if name == "" {
		name = "localhost"
	}
	if err := c.Hello(name); err != nil {
		res.Error = clip(err.Error(), 300)
		return res, nil
	}
	if r.Security == "starttls" {
		res.Stage = "tls"
		if ok, _ := c.Extension("STARTTLS"); !ok {
			res.Error = "the server does not offer STARTTLS"
			return res, nil
		}
		if err := c.StartTLS(tcfg); err != nil {
			res.Error = clip(err.Error(), 300)
			return res, nil
		}
	}
	if r.Username != "" {
		res.Stage = "auth"
		if ok, _ := c.Extension("AUTH"); !ok {
			res.Error = "the server does not offer AUTH"
			return res, nil
		}
		if err := c.Auth(smtp.PlainAuth("", r.Username, r.Password, r.Host)); err != nil {
			res.Error = clip(err.Error(), 300)
			return res, nil
		}
	}
	_ = c.Quit()
	res.OK, res.Stage = true, "done"
	return res, nil
}
