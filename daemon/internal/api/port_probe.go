package api

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"panel/daemon/internal/mcproto"
)

// PortProbeTarget is één poort uit PortProbeRequest.
type PortProbeTarget struct {
	Port  int    `json:"port"`
	Proto string `json:"proto"`
	// Kind (alleen udp): "bedrock" = RakNet unconnected ping; anders een Source-query (A2S_INFO) als algemene UDP-probe.
	Kind string `json:"kind,omitempty"`
}

// PortProbeRequest is het PortProbeRequest-schema (POST /api/system/probe).
type PortProbeRequest struct {
	Host      string            `json:"host"`
	Targets   []PortProbeTarget `json:"targets"`
	TimeoutMS int               `json:"timeout_ms"`
}

// PortProbeResult is één uitkomst in PortProbeResponse.
type PortProbeResult struct {
	Port  int    `json:"port"`
	Proto string `json:"proto"`
	// State: open (TCP-verbinding / UDP-antwoord), refused (RST of ICMP port unreachable), timeout (geen antwoord),
	// error (adres geweigerd, DNS-fout, ...; zie Error).
	State     string  `json:"state"`
	LatencyMS int64   `json:"latency_ms"`
	Error     *string `json:"error"`
}

// PortProbeResponse is het PortProbeResponse-schema.
type PortProbeResponse struct {
	Address string            `json:"address"`
	Results []PortProbeResult `json:"results"`
}

const (
	portProbeMaxTargets = 20
	portProbeParallel   = 5
)

// newPortProbeLimiter: per doeladres 40 poorten direct en daarna één per 3 s; over alle doelen 120 direct en één per seconde.
// Zo kan een gelekt node-token de node niet als poortscanner gebruiken.
func newPortProbeLimiter() *mcproto.Limiter {
	return mcproto.NewLimiter(mcproto.Rate{Every: 3 * time.Second, Burst: 40}, mcproto.Rate{Every: time.Second, Burst: 120}, 1000)
}

func (a *API) portProbe(w http.ResponseWriter, r *http.Request) {
	var req PortProbeRequest
	if !decode(w, r, &req) {
		return
	}
	if !probeHostOK(req.Host) || len(req.Targets) == 0 || len(req.Targets) > portProbeMaxTargets {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid host or 1-20 targets required")
		return
	}
	for _, t := range req.Targets {
		if t.Port < 1 || t.Port > 65535 || (t.Proto != "tcp" && t.Proto != "udp") || (t.Kind != "" && t.Kind != "bedrock" && t.Kind != "generic") {
			writeErr(w, http.StatusBadRequest, "bad_request", "invalid target (port 1-65535, proto tcp|udp, kind generic|bedrock)")
			return
		}
	}
	if req.TimeoutMS <= 0 || req.TimeoutMS > 5000 {
		req.TimeoutMS = 3000
	}
	timeout := time.Duration(req.TimeoutMS) * time.Millisecond
	ip, err := a.resolveProbe(r.Context(), req.Host)
	if err != nil {
		// Geweigerd of onbekend adres: per poort `error` (geen 4xx: de panelkant toont het als "onbekend").
		e := err.Error()
		out := PortProbeResponse{Results: make([]PortProbeResult, len(req.Targets))}
		for i, t := range req.Targets {
			out.Results[i] = PortProbeResult{Port: t.Port, Proto: t.Proto, State: "error", Error: &e}
		}
		writeJSON(w, http.StatusOK, out)
		return
	}
	key := ip.String()
	for range req.Targets {
		if !a.portProbeLimit.Allow(key) {
			writeErr(w, http.StatusTooManyRequests, "rate_limited", "too many port probes, try again later")
			return
		}
	}
	out := PortProbeResponse{Address: key, Results: make([]PortProbeResult, len(req.Targets))}
	sem := make(chan struct{}, portProbeParallel)
	var wg sync.WaitGroup
	for i, t := range req.Targets {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			addr := net.JoinHostPort(key, strconv.Itoa(t.Port))
			out.Results[i] = probePort(r.Context(), addr, t, timeout)
		}()
	}
	wg.Wait()
	writeJSON(w, http.StatusOK, out)
}

// probePort test één poort: TCP-connect, of een UDP-datagram met een antwoord als bewijs.
func probePort(ctx context.Context, addr string, t PortProbeTarget, timeout time.Duration) PortProbeResult {
	res := PortProbeResult{Port: t.Port, Proto: t.Proto}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	start := time.Now()
	var state string
	var err error
	if t.Proto == "tcp" {
		state, err = probeTCP(ctx, addr)
	} else {
		state, err = probeUDP(ctx, addr, udpPayload(t.Kind))
	}
	res.State = state
	res.LatencyMS = time.Since(start).Milliseconds()
	if err != nil && state == "error" {
		e := err.Error()
		res.Error = &e
	}
	return res
}

func classify(err error) string {
	if errors.Is(err, syscall.ECONNREFUSED) {
		return "refused"
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) || strings.Contains(err.Error(), "i/o timeout") {
		return "timeout"
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return "timeout"
	}
	if errors.Is(err, syscall.EHOSTUNREACH) || errors.Is(err, syscall.ENETUNREACH) {
		return "timeout"
	}
	return "error"
}

func probeTCP(ctx context.Context, addr string) (string, error) {
	var d net.Dialer
	c, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return classify(err), err
	}
	_ = c.Close()
	return "open", nil
}

// raknetMagic: de vaste "offline message id" van RakNet.
var raknetMagic = []byte{0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe, 0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78}

func udpPayload(kind string) []byte {
	if kind == "bedrock" {
		// Unconnected ping: 0x01, tijd (int64), magic, client-GUID (int64). Bedrock/Geyser antwoordt met 0x1c (pong).
		b := make([]byte, 0, 33)
		b = append(b, 0x01)
		b = binary.BigEndian.AppendUint64(b, uint64(time.Now().UnixMilli()))
		b = append(b, raknetMagic...)
		b = binary.BigEndian.AppendUint64(b, 0x48617262_6f725072) // "HarborPr"
		return b
	}
	// A2S_INFO (Source-query): veel game-servers (Steam) antwoorden erop; een ander antwoord telt ook als open.
	return append([]byte{0xff, 0xff, 0xff, 0xff, 'T'}, append([]byte("Source Engine Query"), 0)...)
}

// probeUDP stuurt het datagram (twee keer, tegen pakketverlies) op een verbonden socket. Antwoord = open; ICMP port
// unreachable (ECONNREFUSED bij lezen) = refused; niets = timeout (bij UDP zegt dat weinig: een router zonder
// port-forward en een server die niet antwoordt zien er hetzelfde uit).
func probeUDP(ctx context.Context, addr string, payload []byte) (string, error) {
	var d net.Dialer
	c, err := d.DialContext(ctx, "udp", addr)
	if err != nil {
		return classify(err), err
	}
	defer c.Close()
	deadline, _ := ctx.Deadline()
	_ = c.SetDeadline(deadline)
	go func() {
		<-ctx.Done()
		_ = c.SetDeadline(time.Now())
	}()
	half := time.Until(deadline) / 2
	buf := make([]byte, 1500)
	for attempt := 0; attempt < 2; attempt++ {
		if _, err := c.Write(payload); err != nil {
			return classify(err), err
		}
		if attempt == 0 {
			_ = c.SetReadDeadline(time.Now().Add(half))
		} else {
			_ = c.SetReadDeadline(deadline)
		}
		n, err := c.Read(buf)
		if err == nil && n > 0 {
			return "open", nil
		}
		if err != nil {
			st := classify(err)
			if st != "timeout" {
				return st, err
			}
			if ctx.Err() != nil {
				return "timeout", err
			}
		}
	}
	return "timeout", errors.New("no reply")
}
