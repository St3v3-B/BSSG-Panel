package upnp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeRouter is een nagemaakte router op 127.0.0.1 (nooit het echte netwerk).
type fakeRouter struct {
	mu        sync.Mutex
	entries   map[string]Entry
	leases    map[string]string
	adds      int
	calls     int
	external  string
	permanent bool
	noLookup  bool
	refuse    int
	control   string
	srv       *httptest.Server
}

func newRouter(t *testing.T) *fakeRouter {
	r := &fakeRouter{entries: map[string]Entry{}, leases: map[string]string{}, external: "203.0.113.7", control: "/ctl"}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /desc.xml", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device><deviceList><device><deviceList><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>%s</controlURL></service></serviceList></device></deviceList></device></deviceList></device></root>`, r.control)
	})
	mux.HandleFunc("POST /ctl", r.soap)
	r.srv = httptest.NewServer(mux)
	t.Cleanup(r.srv.Close)
	return r
}

func (r *fakeRouter) soap(w http.ResponseWriter, q *http.Request) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls++
	v, _ := leaves(q.Body)
	fault := func(code int) {
		w.WriteHeader(500)
		fmt.Fprintf(w, `<s:Envelope xmlns:s="x"><s:Body><s:Fault><detail><UPnPError><errorCode>%d</errorCode><errorDescription>nope</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`, code)
	}
	k := v["NewProtocol"] + v["NewExternalPort"]
	_, action, _ := strings.Cut(strings.Trim(q.Header.Get("SOAPAction"), `"`), "#")
	switch action {
	case "GetExternalIPAddress":
		fmt.Fprintf(w, `<e><NewExternalIPAddress>%s</NewExternalIPAddress></e>`, r.external)
	case "GetSpecificPortMappingEntry":
		e, ok := r.entries[k]
		switch {
		case r.noLookup:
			fault(401)
		case !ok:
			fault(714)
		default:
			fmt.Fprintf(w, `<e><NewInternalPort>%d</NewInternalPort><NewInternalClient>%s</NewInternalClient><NewPortMappingDescription>%s</NewPortMappingDescription></e>`, e.Port, e.Client, e.Description)
		}
	case "AddPortMapping":
		if r.refuse != 0 {
			fault(r.refuse)
			return
		}
		if r.permanent && v["NewLeaseDuration"] != "0" {
			fault(725)
			return
		}
		p, _ := strconv.Atoi(v["NewInternalPort"])
		r.adds++
		r.entries[k] = Entry{Client: v["NewInternalClient"], Port: p, Description: v["NewPortMappingDescription"]}
		r.leases[k] = v["NewLeaseDuration"]
		io.WriteString(w, `<e/>`)
	case "DeletePortMapping":
		delete(r.entries, k)
		io.WriteString(w, `<e/>`)
	default:
		fault(401)
	}
}

func (r *fakeRouter) has(k string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, ok := r.entries[k]
	return ok
}

type env struct {
	s        *Service
	r        *fakeRouter
	ports    []Port
	lan      string
	discover int
	down     bool
	file     string
}

func newEnv(t *testing.T) *env {
	e := &env{r: newRouter(t), lan: "192.168.1.20", ports: []Port{{Port: 25565, Proto: "tcp", Kind: "game", ServerUUID: "u"}}, file: filepath.Join(t.TempDir(), "state", "upnp.json")}
	e.open(t)
	return e
}

func (e *env) open(t *testing.T) {
	s, err := New(Config{File: e.file, ID: "node1.test", LanIP: func() string { return e.lan }, Block: []int{8080},
		Desired: func(Settings) []Port { return e.ports },
		Discover: func(ctx context.Context, _ string) (Gateway, error) {
			e.discover++
			if e.down {
				return nil, ErrNoGateway
			}
			return connect(ctx, e.r.srv.URL+"/desc.xml", "127.0.0.1")
		}})
	if err != nil {
		t.Fatal(err)
	}
	e.s = s
}

func (e *env) round(t *testing.T, on bool) Status {
	t.Helper()
	if _, err := e.s.Set(Settings{Enabled: on, Games: true}); err != nil {
		t.Fatal(err)
	}
	e.s.Reconcile(context.Background())
	return e.s.Status()
}

func TestOffTouchesNothing(t *testing.T) {
	e := newEnv(t)
	e.s.Reconcile(context.Background())
	if e.discover != 0 || e.s.Status().State != "off" {
		t.Fatalf("discover=%d state=%s", e.discover, e.s.Status().State)
	}
}

func TestOpenRenewClose(t *testing.T) {
	e := newEnv(t)
	st := e.round(t, true)
	if st.State != "ok" || len(st.Ports) != 1 || st.Ports[0].State != "open" || st.ExternalIP != "203.0.113.7" || st.DoubleNAT {
		t.Fatalf("%+v", st)
	}
	if e.r.entries["TCP25565"].Client != e.lan || e.r.leases["TCP25565"] != "3600" {
		t.Fatalf("%+v", e.r.entries)
	}
	e.s.Reconcile(context.Background())
	if e.r.adds != 1 {
		t.Fatalf("te vroeg verlengd: %d", e.r.adds)
	}
	k := key{"tcp", 25565}
	o := e.s.owned[k]
	o.Added = time.Now().Add(-renewAfter)
	e.s.owned[k] = o
	e.s.Reconcile(context.Background())
	if e.r.adds != 2 {
		t.Fatalf("niet verlengd: %d", e.r.adds)
	}
	// Nieuw proces: weet nog wat open staat; server verwijderd = poort dicht.
	e.open(t)
	e.ports = nil
	e.s.Reconcile(context.Background())
	if e.r.has("TCP25565") {
		t.Fatal("poort bleef open")
	}
}

func TestDisableClosesAndRetries(t *testing.T) {
	e := newEnv(t)
	e.round(t, true)
	e.down = true
	if st := e.round(t, false); st.Leftover != 1 || st.State != "no_gateway" {
		t.Fatalf("%+v", st)
	}
	e.down = false
	e.s.Reconcile(context.Background())
	if st := e.s.Status(); st.Leftover != 0 || st.State != "off" || e.r.has("TCP25565") {
		t.Fatalf("%+v", st)
	}
}

func TestNeverTouchesForeignEntries(t *testing.T) {
	e := newEnv(t)
	foreign := Entry{Client: "192.168.1.99", Port: 25565, Description: "Xbox"}
	e.r.entries["TCP25565"] = foreign
	if st := e.round(t, true); st.Ports[0].State != "conflict" {
		t.Fatalf("%+v", st)
	}
	e.round(t, false)
	if e.r.entries["TCP25565"] != foreign || e.r.adds != 0 {
		t.Fatal("andermans regel geraakt")
	}
	// Handmatig naar ons doorgestuurd: open, maar niet van ons.
	e.r.entries["TCP25565"] = Entry{Client: e.lan, Port: 25565, Description: "mijn regel"}
	if st := e.round(t, true); st.Ports[0].State != "open" {
		t.Fatalf("%+v", st)
	}
	e.round(t, false)
	if !e.r.has("TCP25565") {
		t.Fatal("handmatige regel verwijderd")
	}
}

func TestTakenOverEntryIsKept(t *testing.T) {
	e := newEnv(t)
	e.round(t, true)
	e.r.entries["TCP25565"] = Entry{Client: "192.168.1.99", Port: 25565, Description: "Xbox"}
	e.round(t, false)
	if !e.r.has("TCP25565") || e.s.Status().Leftover != 0 {
		t.Fatal("overgenomen regel verwijderd")
	}
}

func TestNewLanAddress(t *testing.T) {
	e := newEnv(t)
	e.round(t, true)
	e.lan = "192.168.1.30"
	e.s.Reconcile(context.Background())
	if e.r.entries["TCP25565"].Client != "192.168.1.30" {
		t.Fatalf("%+v", e.r.entries)
	}
}

func TestRouterQuirks(t *testing.T) {
	e := newEnv(t)
	e.r.permanent, e.r.noLookup = true, true
	if st := e.round(t, true); st.Ports[0].State != "open" || e.r.leases["TCP25565"] != "0" {
		t.Fatalf("%+v", st)
	}
	e.round(t, false)
	if e.r.has("TCP25565") {
		t.Fatal("poort bleef open")
	}
	e.r.noLookup, e.r.refuse = false, 718
	if st := e.round(t, true); st.Ports[0].State != "conflict" {
		t.Fatalf("%+v", st)
	}
	e.r.refuse = 606
	if st := e.round(t, true); st.Ports[0].State != "error" || !strings.Contains(st.Ports[0].Error, "606") {
		t.Fatalf("%+v", st)
	}
	if e.s.Status(); len(e.s.owned) != 0 {
		t.Fatal("geweigerde poort bleef in de boekhouding")
	}
}

func TestBlockedPortsAndAddresses(t *testing.T) {
	e := newEnv(t)
	e.ports = []Port{{Port: 22, Proto: "tcp"}, {Port: 3306, Proto: "tcp"}, {Port: 8080, Proto: "tcp"}, {Port: 2022, Proto: "tcp"}, {Port: 2022, Proto: "tcp"}}
	if st := e.round(t, true); len(st.Ports) != 1 || st.Ports[0].Port.Port != 2022 {
		t.Fatalf("%+v", st)
	}
	e.r.external = "100.70.1.2"
	if st := e.round(t, true); !st.DoubleNAT {
		t.Fatal("CGNAT niet herkend")
	}
	n := e.discover
	e.lan = "203.0.113.9"
	if st := e.round(t, true); st.State != "public_ip" || e.discover != n {
		t.Fatalf("%+v", st)
	}
}

func TestConnectRejectsOtherHosts(t *testing.T) {
	r := newRouter(t)
	r.control = "http://192.0.2.1/ctl"
	if _, err := connect(context.Background(), r.srv.URL+"/desc.xml", "127.0.0.1"); err == nil {
		t.Fatal("control op een ander adres geaccepteerd")
	}
	for _, u := range []string{"http://192.0.2.1/desc.xml", "https://127.0.0.1/x", "file:///etc/passwd", "http://a@127.0.0.1/"} {
		if checkURL(u, "127.0.0.1") == nil {
			t.Errorf("%s geaccepteerd", u)
		}
	}
}

func TestSearch(t *testing.T) {
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	go func() {
		buf := make([]byte, 2048)
		for {
			_, from, err := c.ReadFromUDP(buf)
			if err != nil {
				return
			}
			// Eerst een antwoord dat naar een ander adres wijst: moet genegeerd worden.
			for _, loc := range []string{"http://192.0.2.1/evil.xml", "http://127.0.0.1:5000/desc.xml"} {
				_, _ = c.WriteToUDP([]byte("HTTP/1.1 200 OK\r\nLOCATION: "+loc+"\r\n\r\n"), from)
			}
		}
	}()
	port := c.LocalAddr().(*net.UDPAddr).Port
	loc, err := search(context.Background(), "127.0.0.1", "127.0.0.1", port, 5*time.Second)
	if err != nil || loc != "http://127.0.0.1:5000/desc.xml" {
		t.Fatal(loc, err)
	}
	c.Close()
	if _, err := search(context.Background(), "127.0.0.1", "127.0.0.1", port, 200*time.Millisecond); !errors.Is(err, ErrNoGateway) {
		t.Fatal(err)
	}
}

func TestDefaultGateway(t *testing.T) {
	const table = "Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\n" +
		"wlan0 00000000 0201A8C0 0003 0 0 600 00000000 0 0 0\n" +
		"eth0 00000000 0101A8C0 0003 0 0 100 00000000 0 0 0\n" +
		"eth0 0001A8C0 00000000 0001 0 0 100 00FFFFFF 0 0 0\n"
	if a, ok := defaultGateway(strings.NewReader(table)); !ok || a.String() != "192.168.1.1" {
		t.Fatal(a, ok)
	}
	if _, ok := defaultGateway(strings.NewReader("h\neth0 00000000 017100CB 0003 0 0 0 00000000 0 0 0\n")); ok {
		t.Fatal("publieke router geaccepteerd")
	}
}

func TestLoop(t *testing.T) {
	e := newEnv(t)
	stop, done := make(chan struct{}), make(chan struct{})
	go func() { defer close(done); e.s.Loop(stop) }()
	if _, err := e.s.Set(Settings{Enabled: true, Games: true}); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(10 * time.Second); !e.r.has("TCP25565"); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("niet geopend")
		}
	}
	close(stop)
	<-done
}
