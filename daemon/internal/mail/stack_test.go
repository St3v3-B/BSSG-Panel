package mail

import (
	"context"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/engine"
)

// TestRealStack draait alleen vanuit deploy/test/mail-stack.sh (MAIL_STACK_INSTANCE gezet): de quarantainefuncties
// van de daemon tegen de echte testcontainers (labels panel.test=true + panel.instance=<instance>, nooit de echte
// mailstack). Verwacht drie berichten op hold: spam (score 20) van spammer@outside.test en other@outside.test, en een
// virus (pre-result van een regel CLAM_VIRUS) van virus@outside.test.
func TestRealStack(t *testing.T) {
	inst := os.Getenv("MAIL_STACK_INSTANCE")
	if inst == "" {
		t.Skip("only from deploy/test/mail-stack.sh")
	}
	d, err := engine.NewDocker()
	if err != nil {
		t.Fatal(err)
	}
	s := New(Config{Hostname: "mail.panel.test", Instance: inst, EnvFile: "/nonexistent", Postfix: inst + "-postfix", Dovecot: inst + "-dovecot", Rspamd: inst + "-rspamd", Unbound: inst + "-unbound"}, NewDockerAdapter(d), nil)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	q, err := s.Quarantine(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(q.Items) != 3 {
		t.Fatalf("expected 3 held messages: %+v", q)
	}
	var spam, other, virus QuarantineItem
	for _, it := range q.Items {
		switch it.Sender {
		case "spammer@outside.test":
			spam = it
		case "other@outside.test":
			other = it
		case "virus@outside.test":
			virus = it
		}
	}
	if virus.Reason != "virus" || virus.Virus == "" {
		t.Fatalf("virus item: %+v", virus)
	}
	if spam.QueueID == "" || other.QueueID == "" || spam.Reason != "spam" || spam.Score == nil || len(spam.Symbols) == 0 || spam.Subject != "quarantine test A" || !slices.Equal(spam.Recipients, []string{"alice@panel.test"}) {
		t.Fatalf("unexpected items: %+v", q.Items)
	}
	if len(spam.QueueID) < 12 {
		t.Fatalf("no long queue id: %s", spam.QueueID)
	}
	t.Logf("held: %s (score %.2f, %v), %s", spam.QueueID, *spam.Score, spam.Symbols, other.QueueID)

	p, err := s.QuarantinePreview(ctx, spam.QueueID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(p.Text, "PANEL-QUARANTINE-MARKER") || !strings.Contains(p.Text, "<script>") || p.FromHTML || len(p.Attachments) != 1 || p.Attachments[0].Filename != "invoice.pdf" {
		t.Fatalf("preview: %+v", p)
	}
	hdr := map[string]string{}
	for _, h := range p.Headers {
		hdr[h.Name] = h.Value
	}
	if !strings.HasPrefix(hdr[QuarantineHeader], "reason=spam; score=") || hdr["Subject"] != "quarantine test A" {
		t.Fatalf("headers: %+v", p.Headers)
	}

	// Events leest pas regels die ouder zijn dan eventLag (2 s): de berichten kunnen net binnen zijn.
	var ev Events
	var held, scanned bool
	for try := 0; try < 10 && !(held && scanned); try++ {
		if try > 0 {
			time.Sleep(time.Second)
		}
		if ev, err = s.Events(ctx, time.Now().Add(-30*time.Minute), 0); err != nil {
			t.Fatal(err)
		}
		for _, e := range ev.Events {
			if e.QueueID == spam.QueueID && e.Kind == "held" {
				held = true
			}
			if e.QueueID == spam.QueueID && e.Kind == "scanned" && e.Action == "quarantine" && e.Subject == "quarantine test A" && !e.Authenticated {
				scanned = true
			}
		}
	}
	if !held || !scanned {
		t.Fatalf("events without held/scanned for %s: %d events", spam.QueueID, len(ev.Events))
	}
	kinds := map[string]int{}
	for _, e := range ev.Events {
		kinds[e.Source+"/"+e.Kind]++
	}
	t.Logf("events: %v", kinds)
	// auth_failed: mail-stack.sh liet vóór deze test een IMAP- en een SMTP-login mislukken.
	for _, k := range []string{"postfix/connect", "postfix/queued", "postfix/delivered", "postfix/removed", "rspamd/scanned", "dovecot/auth_failed", "postfix/auth_failed"} {
		if kinds[k] == 0 {
			t.Fatalf("no %s events: %v", k, kinds)
		}
	}

	if err := s.ReleaseQuarantined(ctx, spam.QueueID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteQuarantined(ctx, other.QueueID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteQuarantined(ctx, virus.QueueID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteQuarantined(ctx, other.QueueID); err != ErrNotFound {
		t.Fatalf("second delete: %v", err)
	}
	if del, err := s.PruneQuarantine(ctx, 14*24*time.Hour, 1<<30); err != nil || len(del) != 0 {
		t.Fatal(del, err)
	}
	if err := s.PutAllowlist(ctx, []AllowEntry{{Domain: "panel.test", Sender: "friend@outside.test"}}); err != nil {
		t.Fatal(err)
	}
	q, err = s.Quarantine(ctx)
	if err != nil || len(q.Items) != 0 {
		t.Fatalf("after release/delete: %+v %v", q, err)
	}
	realStackSecurity(t, s, ctx, ev)
}
