package sftpd

import (
	"net"
	"sync"
	"time"
)

// Config begrenst wat een (niet-ingelogde) client kan doen. Nulwaarden = standaard.
type Config struct {
	// MaxPreAuth: gelijktijdige verbindingen die nog niet ingelogd zijn (alle bronnen samen).
	MaxPreAuth int
	// MaxPreAuthPerIP: idem per bron-IP.
	MaxPreAuthPerIP int
	// AuthTimeout: wie niet binnen deze tijd handshake + login afrondt, wordt verbroken.
	AuthTimeout time.Duration
	// FailDelay: minimale duur van een mislukte login, gerekend vanaf het begin van de
	// poging. Onbekende gebruiker en fout wachtwoord duren zo (ongeveer) even lang.
	FailDelay time.Duration
	// MaxFailuresPerIP: mislukte logins per bron-IP binnen FailureWindow; daarna wordt het
	// panel niet meer gevraagd en mislukt elke poging van dat IP.
	MaxFailuresPerIP int
	// MaxFailuresPerUserIP: idem per (gebruikersnaam, bron-IP). Een andere bron kan zo een
	// echte gebruiker niet buitensluiten.
	MaxFailuresPerUserIP int
	// FailureWindow: venster van de tellers (vast venster vanaf de eerste fout).
	FailureWindow time.Duration
	// MaxTracked: maximaal aantal tellers in het geheugen.
	MaxTracked int
}

func (c *Config) defaults() {
	if c.MaxPreAuth <= 0 {
		c.MaxPreAuth = 64
	}
	if c.MaxPreAuthPerIP <= 0 {
		c.MaxPreAuthPerIP = 8
	}
	if c.AuthTimeout <= 0 {
		c.AuthTimeout = 30 * time.Second
	}
	if c.FailDelay <= 0 {
		c.FailDelay = time.Second
	}
	if c.MaxFailuresPerIP <= 0 {
		c.MaxFailuresPerIP = 30
	}
	if c.MaxFailuresPerUserIP <= 0 {
		c.MaxFailuresPerUserIP = 10
	}
	if c.FailureWindow <= 0 {
		c.FailureWindow = 10 * time.Minute
	}
	if c.MaxTracked <= 0 {
		c.MaxTracked = 10000
	}
}

// remoteIP is het IP zonder poort.
func remoteIP(a net.Addr) string {
	if t, ok := a.(*net.TCPAddr); ok {
		return t.IP.String()
	}
	h, _, err := net.SplitHostPort(a.String())
	if err != nil {
		return a.String()
	}
	return h
}

// preAuth telt verbindingen die nog niet ingelogd zijn.
type preAuth struct {
	mu    sync.Mutex
	max   int
	perIP int
	total int
	byIP  map[string]int
}

func newPreAuth(max, perIP int) *preAuth {
	return &preAuth{max: max, perIP: perIP, byIP: map[string]int{}}
}

// acquire geeft een release-functie (veilig om vaker aan te roepen), of nil als een limiet
// bereikt is. De map bevat alleen IP's met lopende verbindingen (begrensd door max).
func (p *preAuth) acquire(ip string) func() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.total >= p.max || p.byIP[ip] >= p.perIP {
		return nil
	}
	p.total++
	p.byIP[ip]++
	var once sync.Once
	return func() {
		once.Do(func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			p.total--
			if p.byIP[ip]--; p.byIP[ip] <= 0 {
				delete(p.byIP, ip)
			}
		})
	}
}

func (p *preAuth) count() (total int, byIP map[string]int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	m := make(map[string]int, len(p.byIP))
	for k, v := range p.byIP {
		m[k] = v
	}
	return p.total, m
}

// failures: tellers met een vast venster en een vast maximum aantal sleutels.
type failures struct {
	mu     sync.Mutex
	window time.Duration
	max    int
	now    func() time.Time
	m      map[string]*counter
}

type counter struct {
	n     int
	until time.Time
}

func newFailures(window time.Duration, max int) *failures {
	return &failures{window: window, max: max, now: time.Now, m: map[string]*counter{}}
}

func (f *failures) get(key string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.m[key]
	if c == nil {
		return 0
	}
	if !f.now().Before(c.until) {
		delete(f.m, key)
		return 0
	}
	return c.n
}

func (f *failures) hit(key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	c := f.m[key]
	if c != nil && !now.Before(c.until) {
		c = nil
	}
	if c == nil {
		if _, ok := f.m[key]; !ok && len(f.m) >= f.max {
			f.evict(now)
		}
		c = &counter{until: now.Add(f.window)}
		f.m[key] = c
	}
	c.n++
}

func (f *failures) reset(key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.m, key)
}

// evict ruimt verlopen tellers op; is het daarna nog vol, dan gaat de oudste eruit.
// Alleen aangeroepen als de map vol is (onder f.mu).
func (f *failures) evict(now time.Time) {
	var oldest string
	var oldestUntil time.Time
	for k, c := range f.m {
		if !now.Before(c.until) {
			delete(f.m, k)
			continue
		}
		if oldest == "" || c.until.Before(oldestUntil) {
			oldest, oldestUntil = k, c.until
		}
	}
	if len(f.m) >= f.max && oldest != "" {
		delete(f.m, oldest)
	}
}

func (f *failures) size() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.m)
}

func ipKey(ip string) string           { return "ip\x00" + ip }
func userIPKey(user, ip string) string { return "u\x00" + user + "\x00" + ip }
