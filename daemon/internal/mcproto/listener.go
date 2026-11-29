package mcproto

import (
	"errors"
	"net"
	"sync"
	"time"
)

// Listener luistert namens een slapende server op zijn poort.
type Listener struct {
	ln    net.Listener
	rs    *Responder
	wg    sync.WaitGroup
	mu    sync.Mutex
	perIP map[string]int
	total int

	// MaxConns totaal en MaxPerIP tegelijk open verbindingen (per IPKey: IPv4-adres of /64).
	MaxConns, MaxPerIP int
	// ConnRate begrenst nieuwe verbindingen per IPKey en globaal (nil = geen).
	ConnRate *Limiter
}

// DefaultConnRate: per adres 10 verbindingen direct en daarna één per 2 s; globaal 200 direct en
// daarna 50 per seconde. Ruim genoeg voor server-list-pings van echte spelers, maar één host
// kan de slots niet continu bezet houden of de CPU laten draaien op handshakes.
func DefaultConnRate() *Limiter {
	return NewLimiter(Rate{Every: 2 * time.Second, Burst: 10}, Rate{Every: 20 * time.Millisecond, Burst: 200}, 4096)
}

// Listen bindt addr (tcp) en beantwoordt verbindingen met rs.
func Listen(addr string, rs *Responder) (*Listener, error) {
	return listen(addr, rs, DefaultConnRate())
}

func listen(addr string, rs *Responder, connRate *Limiter) (*Listener, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	l := &Listener{ln: ln, rs: rs, perIP: map[string]int{}, MaxConns: 64, MaxPerIP: 4, ConnRate: connRate}
	l.wg.Add(1)
	go l.accept()
	return l, nil
}

// Addr is het luisteradres.
func (l *Listener) Addr() string { return l.ln.Addr().String() }

// Close sluit de listener en wacht tot alle verbindingen klaar zijn (hooguit de timeout).
func (l *Listener) Close() {
	_ = l.ln.Close()
	l.wg.Wait()
}

func (l *Listener) accept() {
	defer l.wg.Done()
	for {
		c, err := l.ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			time.Sleep(50 * time.Millisecond)
			continue
		}
		ip := IPKey(c.RemoteAddr())
		if !l.ConnRate.Allow(ip) {
			c.Close()
			continue
		}
		l.mu.Lock()
		if l.total >= l.MaxConns || l.perIP[ip] >= l.MaxPerIP {
			l.mu.Unlock()
			c.Close()
			continue
		}
		l.total++
		l.perIP[ip]++
		l.mu.Unlock()
		l.wg.Add(1)
		go func() {
			defer l.wg.Done()
			_ = l.rs.Serve(c)
			l.mu.Lock()
			l.total--
			if l.perIP[ip]--; l.perIP[ip] <= 0 {
				delete(l.perIP, ip)
			}
			l.mu.Unlock()
		}()
	}
}
