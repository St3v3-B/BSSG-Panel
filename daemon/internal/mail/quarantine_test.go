package mail

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/engine"
)

func qService(t *testing.T) (*Service, *FakeDocker) {
	t.Helper()
	fd := NewFakeDocker()
	l := map[string]string{"panel.managed": "true", "panel.instance": "main", "panel.role": "mail"}
	fd.Add(engine.ContainerSummary{ID: "pf", Name: "panel-postfix", Labels: l, State: "running"})
	fd.Add(engine.ContainerSummary{ID: "rs", Name: "panel-rspamd", Labels: l, State: "running"})
	// Vreemde container met dezelfde naam maar zonder role=mail: nooit aanraken.
	fd.Add(engine.ContainerSummary{ID: "x", Name: "panel-postfix-x", Labels: map[string]string{"panel.managed": "true"}, State: "running"})
	return New(Config{Hostname: "mail.panel.test", EnvFile: filepath.Join(t.TempDir(), "none.env")}, fd, nil), fd
}

const postcatOut = `*** ENVELOPE RECORDS hold/4XQZ1z2ABC ***
message_size:            1234             567               1               0            1234               0
sender: spam@deals.invalid
recipient: info@klant.test
*** MESSAGE CONTENTS hold/4XQZ1z2ABC ***
Received: from mx.deals.invalid (mx.deals.invalid [198.51.100.7])
	by mail.panel.test (Postfix) with ESMTP id 4XQZ1z2ABC
From: =?UTF-8?B?RGVhbHMg4oKs?= <spam@deals.invalid>
Subject: You won
 a prize
Message-ID: <abc@deals.invalid>
X-Panel-Quarantine: reason=spam; score=16.20; symbols=BAYES_SPAM(5.10),URIBL_BLACK(7.50)

*** HEADER EXTRACTED hold/4XQZ1z2ABC ***
*** MESSAGE FILE END hold/4XQZ1z2ABC ***
*** ENVELOPE RECORDS hold/4XQZ1z2DEF ***
sender: billing@invoice.invalid
*** MESSAGE CONTENTS hold/4XQZ1z2DEF ***
From: billing@invoice.invalid
Subject: Factuur
X-Panel-Quarantine: reason=virus; virus=Eicar-Signature

*** MESSAGE FILE END hold/4XQZ1z2DEF ***
`

func TestParsePostcatHeaders(t *testing.T) {
	h := ParsePostcatHeaders(postcatOut)
	a := h["4XQZ1z2ABC"]
	if a.Subject != "You won a prize" || a.From != "Deals € <spam@deals.invalid>" || a.MessageID != "abc@deals.invalid" || a.Reason != "spam" || a.Score == nil || *a.Score != 16.2 || len(a.Symbols) != 2 {
		t.Fatalf("%+v", a)
	}
	b := h["4XQZ1z2DEF"]
	if b.Reason != "virus" || b.Virus != "Eicar-Signature" || b.Score != nil {
		t.Fatalf("%+v", b)
	}
}

func holdHandler(queue *[]string, calls *[]string) func(string, []string, string) (string, string, int, bool) {
	return func(c string, argv []string, stdin string) (string, string, int, bool) {
		*calls = append(*calls, c+" "+strings.Join(argv, " ")+"|"+strings.TrimSpace(stdin))
		switch argv[0] {
		case "postqueue":
			if argv[1] == "-j" {
				return strings.Join(*queue, "\n") + "\n", "", 0, true
			}
			return "", "", 0, true
		case "postcat":
			if argv[1] == "-b" {
				return "*** MESSAGE CONTENTS hold/" + argv[4] + " ***\nFrom: a@deals.invalid\nSubject: hi\nContent-Type: text/html\n\n<p>Hallo <b>daar</b></p><script>alert(1)</script>\n*** MESSAGE FILE END hold/" + argv[4] + " ***\n", "", 0, true
			}
			return postcatOut, "", 0, true
		case "postsuper":
			return "", "postsuper: Deleted: 1 message\n", 0, true
		}
		return "", "", 0, false
	}
}

func pq(name, id string, at int64, size int64, rcpt string) string {
	return fmt.Sprintf(`{"queue_name":%q,"queue_id":%q,"arrival_time":%d,"message_size":%d,"sender":"Spam@Deals.invalid","recipients":[{"address":%q}]}`, name, id, at, size, rcpt)
}

func TestQuarantineFlow(t *testing.T) {
	s, fd := qService(t)
	now := time.Now().Unix()
	queue := []string{
		pq("hold", "4XQZ1z2DEF", now-10, 2000, "info@klant.test"),
		pq("deferred", "4XQZ1z2ZZZ", now-100, 10, "x@elders.invalid"),
		pq("hold", "4XQZ1z2ABC", now-20, 1000, "Info@Klant.test"),
	}
	var calls []string
	fd.Handler = holdHandler(&queue, &calls)
	ctx := context.Background()

	q, err := s.Quarantine(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(q.Items) != 2 || q.TotalBytes != 3000 || q.Items[0].QueueID != "4XQZ1z2ABC" || q.Items[0].Reason != "spam" || q.Items[0].Sender != "spam@deals.invalid" || q.Items[0].Recipients[0] != "info@klant.test" || q.Items[1].Virus != "Eicar-Signature" {
		t.Fatalf("%+v", q)
	}
	// Tweede keer uit de cache: geen postcat meer.
	n := len(calls)
	if _, err := s.Quarantine(ctx); err != nil {
		t.Fatal(err)
	}
	for _, c := range calls[n:] {
		if strings.Contains(c, "postcat") {
			t.Fatalf("not cached: %v", calls[n:])
		}
	}

	p, err := s.QuarantinePreview(ctx, "4XQZ1z2ABC")
	if err != nil {
		t.Fatal(err)
	}
	if !p.FromHTML || p.Text != "Hallo daar" || strings.Contains(p.Text, "alert") {
		t.Fatalf("%+v", p)
	}

	// Niet in de hold-queue (deferred of onbekend) → ErrNotFound, en er wordt niets uitgevoerd.
	for _, id := range []string{"4XQZ1z2ZZZ", "4XQZ1z2NOP"} {
		if err := s.ReleaseQuarantined(ctx, id); !errors.Is(err, ErrNotFound) {
			t.Fatal(id, err)
		}
		if err := s.DeleteQuarantined(ctx, id); !errors.Is(err, ErrNotFound) {
			t.Fatal(id, err)
		}
	}
	if err := s.DeleteQuarantined(ctx, "ALL"); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	for _, c := range calls {
		if strings.Contains(c, "postsuper") {
			t.Fatalf("postsuper for a non-held message: %v", c)
		}
	}
	if err := s.ReleaseQuarantined(ctx, "4XQZ1z2ABC"); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteQuarantined(ctx, "4XQZ1z2DEF"); err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(calls, "\n")
	for _, want := range []string{"panel-postfix postsuper -H 4XQZ1z2ABC|", "panel-postfix postqueue -i 4XQZ1z2ABC|", "panel-postfix postsuper -d 4XQZ1z2DEF hold|"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in\n%s", want, joined)
		}
	}
}

func TestPruneQuarantine(t *testing.T) {
	s, fd := qService(t)
	now := time.Now().Unix()
	queue := []string{
		pq("hold", "AAAAA1", now-20*86400, 100, "a@klant.test"), // te oud
		pq("hold", "BBBBB2", now-3600, 600<<10, "a@klant.test"),
		pq("hold", "CCCCC3", now-60, 600<<10, "a@klant.test"),
		pq("active", "DDDDD4", now-30*86400, 100, "a@klant.test"), // nooit buiten hold
	}
	var calls []string
	fd.Handler = holdHandler(&queue, &calls)
	if _, err := s.PruneQuarantine(context.Background(), time.Minute, 1<<20); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	del, err := s.PruneQuarantine(context.Background(), 14*24*time.Hour, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(del, ",") != "AAAAA1,BBBBB2" {
		t.Fatal(del)
	}
	last := calls[len(calls)-1]
	if last != "panel-postfix postsuper -d - hold|AAAAA1\nBBBBB2" {
		t.Fatalf("%q", last)
	}
}

func TestPutAllowlist(t *testing.T) {
	s, fd := qService(t)
	ctx := context.Background()
	if err := s.PutAllowlist(ctx, []AllowEntry{{Domain: "klant.test", Sender: "bad sender"}}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if err := s.PutAllowlist(ctx, []AllowEntry{{Domain: "Klant.test", Sender: "@Leverancier.invalid"}, {Domain: "klant.test", Sender: "alice@voorbeeld.test"}, {Domain: "klant.test", Sender: "alice@voorbeeld.test"}}); err != nil {
		t.Fatal(err)
	}
	got := fd.Files["panel-rspamd"]["/var/lib/rspamd/dkim/"+AllowMap]
	if !strings.HasSuffix(got, "klant.test:@leverancier.invalid\nklant.test:alice@voorbeeld.test\n") {
		t.Fatalf("%q", got)
	}
	n := len(fd.Calls())
	if err := s.PutAllowlist(ctx, []AllowEntry{{Domain: "klant.test", Sender: "alice@voorbeeld.test"}, {Domain: "klant.test", Sender: "@leverancier.invalid"}}); err != nil {
		t.Fatal(err)
	}
	if len(fd.Calls()) != n+1 { // alleen cat: niets veranderd
		t.Fatalf("rewritten: %+v", fd.Calls()[n:])
	}
}

func TestParsePreviewMultipart(t *testing.T) {
	raw := "From: a@deals.invalid\r\nTo: b@klant.test\r\nSubject: =?ISO-8859-1?Q?caf=E9?=\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=X\r\n\r\n" +
		"--X\r\nContent-Type: multipart/alternative; boundary=Y\r\n\r\n--Y\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=E9 open <img src=3Dhttp://x.invalid/t.gif>\r\n--Y\r\nContent-Type: text/html\r\n\r\n<b>html</b>\r\n--Y--\r\n" +
		"--X\r\nContent-Type: application/zip; name=factuur.zip\r\nContent-Disposition: attachment; filename=factuur.zip\r\nContent-Transfer-Encoding: base64\r\n\r\nUEsDBBQ=\r\n--X--\r\n"
	p := ParsePreview([]byte(raw), false)
	if p.FromHTML || !strings.HasPrefix(p.Text, "Café open <img src=http://x.invalid/t.gif>") {
		t.Fatalf("%q", p.Text)
	}
	if len(p.Attachments) != 1 || p.Attachments[0].Filename != "factuur.zip" || p.Attachments[0].Size != 5 {
		t.Fatalf("%+v", p.Attachments)
	}
	var subj string
	for _, h := range p.Headers {
		if h.Name == "Subject" {
			subj = h.Value
		}
	}
	if subj != "café" {
		t.Fatalf("%q", subj)
	}
	big := ParsePreview([]byte("Subject: x\r\n\r\n"+strings.Repeat("a", maxPreviewText+10)), false)
	if !big.Truncated || len(big.Text) != maxPreviewText {
		t.Fatal(big.Truncated, len(big.Text))
	}
}

func TestHTMLToText(t *testing.T) {
	got := HTMLToText(`<html><head><style>p{}</style></head><body><p>Een &amp; twee</p><ul><li>a</li><li>b</li></ul><script>x()</script><!-- c --></body></html>`)
	if got != "Een & twee\n\n• a\n• b" {
		t.Fatalf("%q", got)
	}
}
