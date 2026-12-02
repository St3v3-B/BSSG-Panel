package api

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func portProbeCall(t *testing.T, h http.Handler, body string) (int, PortProbeResponse) {
	t.Helper()
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/system/probe", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer tok")
	h.ServeHTTP(rr, req)
	var out PortProbeResponse
	if rr.Code == 200 {
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
	}
	return rr.Code, out
}

// freePort geeft een poort op 127.0.0.1 waar (nu) niets op luistert.
func freePort(t *testing.T, network string) int {
	t.Helper()
	if network == "udp" {
		c, err := net.ListenPacket("udp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		p := c.LocalAddr().(*net.UDPAddr).Port
		_ = c.Close()
		return p
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := l.Addr().(*net.TCPAddr).Port
	_ = l.Close()
	return p
}

func TestPortProbeAuthAndValidation(t *testing.T) {
	h := metricsAPI(t, true)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest("POST", "/api/system/probe", strings.NewReader(`{"host":"127.0.0.1","targets":[{"port":1,"proto":"tcp"}]}`)))
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("zonder token: %d", rr.Code)
	}
	many := make([]string, 21)
	for i := range many {
		many[i] = `{"port":1,"proto":"tcp"}`
	}
	for _, body := range []string{
		`{"host":"127.0.0.1","targets":[]}`,
		`{"host":"127.0.0.1","targets":[` + strings.Join(many, ",") + `]}`,
		`{"host":"127.0.0.1","targets":[{"port":0,"proto":"tcp"}]}`,
		`{"host":"127.0.0.1","targets":[{"port":80,"proto":"icmp"}]}`,
		`{"host":"127.0.0.1","targets":[{"port":80,"proto":"udp","kind":"x"}]}`,
		`{"host":"bad host!","targets":[{"port":80,"proto":"tcp"}]}`,
	} {
		if code, _ := portProbeCall(t, h, body); code != 400 {
			t.Errorf("%s: %d, wil 400", body, code)
		}
	}
}

func TestPortProbeBlocksPrivate(t *testing.T) {
	h := metricsAPI(t, false) // productie: privé-adressen geweigerd
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)
	for _, host := range []string{"127.0.0.1", "10.0.0.1", "192.168.178.20", "172.16.0.1", "169.254.169.254", "100.64.1.1", "localhost", "::1", "fd00::1"} {
		code, out := portProbeCall(t, h, `{"host":"`+host+`","targets":[{"port":`+port+`,"proto":"tcp"}]}`)
		if code != 200 || len(out.Results) != 1 || out.Results[0].State != "error" || out.Results[0].Error == nil || !strings.Contains(*out.Results[0].Error, "blocked") {
			t.Errorf("%s: niet geweigerd: %d %+v", host, code, out)
		}
	}
}

func TestPortProbeTCPAndUDP(t *testing.T) {
	h := metricsAPI(t, true) // tests: loopback toegestaan
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	// UDP-echo die als Bedrock-server antwoordt (0x1c) op een unconnected ping, en op alles anders iets teruggeeft.
	uc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer uc.Close()
	pingSeen := make(chan []byte, 4)
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := uc.ReadFrom(buf)
			if err != nil {
				return
			}
			if n > 0 && buf[0] == 0x01 {
				select {
				case pingSeen <- append([]byte(nil), buf[:n]...):
				default:
				}
				_, _ = uc.WriteTo([]byte{0x1c, 0, 0}, from)
				continue
			}
			_, _ = uc.WriteTo([]byte("pong"), from)
		}
	}()
	// Een UDP-socket die nooit antwoordt.
	silent, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()

	tcpOpen := ln.Addr().(*net.TCPAddr).Port
	tcpClosed := freePort(t, "tcp")
	udpOpen := uc.LocalAddr().(*net.UDPAddr).Port
	udpClosed := freePort(t, "udp")
	udpSilent := silent.LocalAddr().(*net.UDPAddr).Port
	body, _ := json.Marshal(PortProbeRequest{Host: "127.0.0.1", TimeoutMS: 800, Targets: []PortProbeTarget{
		{Port: tcpOpen, Proto: "tcp"},
		{Port: tcpClosed, Proto: "tcp"},
		{Port: udpOpen, Proto: "udp", Kind: "bedrock"},
		{Port: udpOpen, Proto: "udp"},
		{Port: udpClosed, Proto: "udp"},
		{Port: udpSilent, Proto: "udp", Kind: "bedrock"},
	}})
	start := time.Now()
	code, out := portProbeCall(t, h, string(body))
	if code != 200 || len(out.Results) != 6 || out.Address != "127.0.0.1" {
		t.Fatalf("%d %+v", code, out)
	}
	want := []string{"open", "refused", "open", "open", "refused", "timeout"}
	for i, w := range want {
		if out.Results[i].State != w {
			t.Errorf("doel %d (%d/%s): %s, wil %s (%v)", i, out.Results[i].Port, out.Results[i].Proto, out.Results[i].State, w, out.Results[i].Error)
		}
	}
	if time.Since(start) > 3*time.Second {
		t.Errorf("duurde te lang: %s", time.Since(start))
	}
	var gotPing []byte
	select {
	case gotPing = <-pingSeen:
	default:
		t.Fatal("geen RakNet-ping ontvangen")
	}
	if len(gotPing) != 33 || string(gotPing[9:25]) != string(raknetMagic) {
		t.Errorf("RakNet-ping onjuist: %x", gotPing)
	}
}

func TestPortProbeRateLimit(t *testing.T) {
	h := metricsAPI(t, true)
	closed := freePort(t, "tcp")
	targets := make([]string, 20)
	for i := range targets {
		targets[i] = `{"port":` + strconv.Itoa(closed) + `,"proto":"tcp"}`
	}
	body := `{"host":"127.0.0.1","timeout_ms":300,"targets":[` + strings.Join(targets, ",") + `]}`
	for i := 0; i < 2; i++ {
		if code, _ := portProbeCall(t, h, body); code != 200 {
			t.Fatalf("verzoek %d: %d", i, code)
		}
	}
	if code, _ := portProbeCall(t, h, body); code != http.StatusTooManyRequests {
		t.Fatalf("derde verzoek: %d, wil 429", code)
	}
}
