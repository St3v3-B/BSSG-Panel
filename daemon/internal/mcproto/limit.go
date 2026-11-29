package mcproto

import (
	"net"
	"net/netip"
	"sync"
	"time"
)

// Rate is een token bucket: Burst stuks direct, daarna één per Every.
type Rate struct {
	Every time.Duration
	Burst int
}

type bucket struct {
	tokens float64
	at     time.Time
}

func (b *bucket) take(r Rate, now time.Time) bool {
	if r.Burst <= 0 {
		return true // geen limiet
	}
	if b.at.IsZero() {
		b.tokens, b.at = float64(r.Burst), now
	}
	if r.Every > 0 {
		b.tokens += float64(now.Sub(b.at)) / float64(r.Every)
		if b.tokens > float64(r.Burst) {
			b.tokens = float64(r.Burst)
		}
	}
	b.at = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// full: de bucket is weer helemaal gevuld, dus vergeten kan zonder gedrag te veranderen.
func (b *bucket) full(r Rate, now time.Time) bool {
	return r.Every <= 0 || b.tokens+float64(now.Sub(b.at))/float64(r.Every) >= float64(r.Burst)
}

// Limiter begrenst gebeurtenissen per sleutel (IP-adres, zie IPKey) én globaal. Het aantal
// sleutels is begrensd (MaxKeys): is de tabel vol, dan worden eerst volle buckets vergeten;
// lukt dat niet, dan wordt een nieuwe sleutel geweigerd. Zo kost een aanvaller met veel adressen
// hooguit MaxKeys buckets geheugen en verdringt hij de bestaande (echte) spelers niet.
type Limiter struct {
	PerKey, Global Rate
	MaxKeys        int

	mu     sync.Mutex
	keys   map[string]*bucket
	global bucket
	now    func() time.Time // voor tests
}

// NewLimiter maakt een Limiter.
func NewLimiter(perKey, global Rate, maxKeys int) *Limiter {
	return &Limiter{PerKey: perKey, Global: global, MaxKeys: maxKeys, keys: map[string]*bucket{}}
}

// Allow verbruikt een token van key en van de globale bucket; false als een van beide op is.
// Bij een weigering per sleutel wordt de globale bucket niet aangesproken.
func (l *Limiter) Allow(key string) bool {
	if l == nil {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if l.now != nil {
		now = l.now()
	}
	b := l.keys[key]
	if b == nil {
		if l.MaxKeys > 0 && len(l.keys) >= l.MaxKeys {
			for k, o := range l.keys {
				if o.full(l.PerKey, now) {
					delete(l.keys, k)
				}
			}
			if len(l.keys) >= l.MaxKeys {
				return false
			}
		}
		b = &bucket{}
		l.keys[key] = b
	}
	if !b.take(l.PerKey, now) {
		return false
	}
	if !l.global.take(l.Global, now) {
		b.tokens++ // niet aan deze sleutel aanrekenen
		return false
	}
	return true
}

// Keys is het aantal bijgehouden sleutels (voor tests).
func (l *Limiter) Keys() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.keys)
}

// IPKey is de limietsleutel van een adres: het IPv4-adres, of het /64-prefix bij IPv6 (één
// aansluiting krijgt doorgaans een hele /64, dus per adres limiteren zou niets begrenzen).
func IPKey(addr net.Addr) string {
	s := addr.String()
	if host, _, err := net.SplitHostPort(s); err == nil {
		s = host
	}
	ip, err := netip.ParseAddr(s)
	if err != nil {
		return s
	}
	ip = ip.Unmap().WithZone("")
	if ip.Is6() {
		p, _ := ip.Prefix(64)
		return p.String()
	}
	return ip.String()
}
