package mail

import (
	"bytes"
	"context"
	"crypto/tls"
	"net"
	"net/smtp"
	"os"
	"strings"
	"testing"
	"time"
)

// realStackSecurity draait vanuit TestRealStack (deploy/test/mail-stack.sh) tegen de testcontainers: de limieten-map
// in panel-rspamd, de postscreen-lijst en de relay-host in panel-postfix, en een echte aflevering via een nep-relay
// (STARTTLS met certificaatcontrole, AUTH PLAIN) die op de gateway van het testnetwerk luistert.
func realStackSecurity(t *testing.T, s *Service, ctx context.Context, ev Events) {
	var dovecotFail, postfixFail bool
	for _, e := range ev.Events {
		if e.Kind == "auth_failed" && e.Source == "dovecot" && e.Service == "imap" && e.IP != "" && e.User == "alice@panel.test" {
			dovecotFail = true
		}
		if e.Kind == "auth_failed" && e.Source == "postfix" && e.Service == "submission" && e.IP != "" {
			postfixFail = true
		}
	}
	if !dovecotFail || !postfixFail {
		t.Fatalf("auth_failed events: dovecot imap %v, postfix submission %v", dovecotFail, postfixFail)
	}

	if err := s.PutRateLimits(ctx, &RateLimitPair{Hour: 1000, Day: 5000}, []RateLimit{{Address: "carol@panel.test", Hour: 3, Day: 10}}); err != nil {
		t.Fatal(err)
	}
	if m, err := s.exec(ctx, s.cfg.Rspamd, nil, "cat", "--", s.cfg.DKIMDir+"/"+RateLimitMap); err != nil || !strings.Contains(m, "carol@panel.test 3:10\n") {
		t.Fatalf("ratelimit.map: %q %v", m, err)
	}
	if err := s.PutPostscreen(ctx, []string{"198.51.100.0/24"}, []string{"192.0.2.66"}); err != nil {
		t.Fatal(err)
	}
	if m, err := s.exec(ctx, s.cfg.Postfix, nil, "postmap", "-q", "192.0.2.66", "cidr:"+PostscreenFile); err != nil || strings.TrimSpace(m) != "reject" {
		t.Fatalf("postscreen cidr lookup: %q %v", m, err)
	}
	if err := s.PutPostscreen(ctx, nil, nil); err != nil {
		t.Fatal(err)
	}

	gw, p587, pw := os.Getenv("MAIL_STACK_GATEWAY"), os.Getenv("MAIL_STACK_SUBMISSION_PORT"), os.Getenv("MAIL_STACK_ALICE_PW")
	if gw == "" || p587 == "" || pw == "" {
		t.Fatal("MAIL_STACK_GATEWAY, MAIL_STACK_SUBMISSION_PORT and MAIL_STACK_ALICE_PW are required")
	}
	const relayHost = "relay.panel.test"
	f := newFakeRelayAt(t, relayHost, false, net.JoinHostPort(gw, "0"))
	_, port, _ := net.SplitHostPort(f.ln.Addr().String())
	// Alleen in de testcontainer: de nep-relay als host bekend maken en zijn certificaat vertrouwen.
	if _, err := s.exec(ctx, s.cfg.Postfix, strings.NewReader(gw+" "+relayHost+"\n"), "sh", "-c", "cat >> /etc/hosts"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.exec(ctx, s.cfg.Postfix, bytes.NewReader(f.PEM()), "sh", "-c", "cat >> /etc/ssl/certs/ca-certificates.crt"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.exec(ctx, s.cfg.Postfix, nil, "bash", "-c", "exec 3<>/dev/tcp/"+relayHost+"/"+port); err != nil {
		t.Fatalf("the postfix container cannot reach the fake relay on the gateway %s:%s (host firewall?): %v", gw, port, err)
	}
	relay := Relay{Enabled: true, Host: relayHost, Port: atoi(port), Security: "starttls", Username: "relay-user", Password: "goed"}
	if err := s.PutRelay(ctx, relay); err != nil {
		t.Fatal(err)
	}
	if dt, _ := s.exec(ctx, s.cfg.Postfix, nil, "postconf", "-h", "default_transport"); strings.TrimSpace(dt) != "panelrelay:["+relayHost+"]:"+port {
		t.Fatalf("default_transport = %q", dt)
	}
	if m, _ := s.exec(ctx, s.cfg.Postfix, nil, "stat", "-c", "%U %a", RelayPasswdFile); strings.TrimSpace(m) != "root 600" {
		t.Fatalf("relay_passwd: %q", m)
	}
	// Proefverbinding vanaf de "host" (deze test), met de CA van de nep-relay.
	s.RelayTest = RelayTester{Dial: func(ctx context.Context, n, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, n, f.ln.Addr().String())
	}, RootCAs: f.pool}
	if res, err := s.TestRelay(ctx, relay); err != nil || !res.OK {
		t.Fatalf("TestRelay: %+v %v", res, err)
	}

	// Versturen als alice (submission 587) naar een extern adres: Postfix levert af via de relay-host.
	c, err := smtp.Dial("127.0.0.1:" + p587)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Hello("client.panel.test"); err != nil {
		t.Fatal(err)
	}
	if err := c.StartTLS(&tls.Config{InsecureSkipVerify: true}); err != nil { //nolint:gosec // testcertificaat
		t.Fatal(err)
	}
	if err := c.Auth(smtp.PlainAuth("", "alice@panel.test", pw, "127.0.0.1")); err != nil {
		t.Fatal(err)
	}
	if err := c.Mail("alice@panel.test"); err != nil {
		t.Fatal(err)
	}
	if err := c.Rcpt("someone@external.test"); err != nil {
		t.Fatal(err)
	}
	w, _ := c.Data()
	_, _ = w.Write([]byte("From: alice@panel.test\r\nTo: someone@external.test\r\nSubject: via relay host\r\n\r\nPANEL-RELAY-MARKER\r\n"))
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	_ = c.Quit()
	select {
	case <-f.got:
	case <-time.After(60 * time.Second):
		q, _ := s.Queue(ctx)
		t.Fatalf("relay host received nothing; queue: %+v", q)
	}
	f.mu.Lock()
	msg, auth := f.msgs[0], f.auth
	f.mu.Unlock()
	if !strings.Contains(msg, "someone@external.test") || !strings.Contains(msg, "PANEL-RELAY-MARKER") || !strings.Contains(msg, "DKIM-Signature:") {
		t.Fatalf("relayed message: %q", msg)
	}
	if len(auth) == 0 || auth[len(auth)-1] != "relay-user:goed" {
		t.Fatalf("relay auth: %v", auth)
	}
	t.Logf("relay host %s:%s received the message (STARTTLS, AUTH, DKIM-signed)", relayHost, port)

	if err := s.PutRelay(ctx, Relay{}); err != nil {
		t.Fatal(err)
	}
	if dt, _ := s.exec(ctx, s.cfg.Postfix, nil, "postconf", "-h", "default_transport"); strings.TrimSpace(dt) != "smtp" {
		t.Fatalf("default_transport after disable = %q", dt)
	}
}

func atoi(s string) int {
	n := 0
	for _, c := range s {
		n = n*10 + int(c-'0')
	}
	return n
}
