package mail

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

var t0 = time.Now().UTC().Add(-time.Hour).Truncate(time.Second)

func pfx(sec int, line string) string {
	return t0.Add(time.Duration(sec)*time.Second).Format(time.RFC3339Nano) + " Nov 29 10:00:00 mail postfix/" + line
}

var postfixLog = []string{
	pfx(1, "smtpd[101]: 4XQZ1z2ABC: client=mx.deals.invalid[198.51.100.7]"),
	pfx(2, "cleanup[102]: 4XQZ1z2ABC: message-id=<abc@deals.invalid>"),
	pfx(3, "cleanup[102]: 4XQZ1z2ABC: milter-hold: END-OF-MESSAGE from mx.deals.invalid[198.51.100.7]: milter triggers HOLD action; from=<spam@deals.invalid> to=<info@klant.test> proto=ESMTP helo=<mx.deals.invalid>"),
	pfx(4, "submission/smtpd[103]: 4XQZ1z2OUT: client=unknown[192.0.2.44], sasl_method=PLAIN, sasl_username=sanne@klant.test"),
	pfx(5, "cleanup[102]: 4XQZ1z2OUT: message-id=<out-1@klant.test>"),
	pfx(6, "qmgr[50]: 4XQZ1z2OUT: from=<sanne@klant.test>, size=1520, nrcpt=1 (queue active)"),
	pfx(7, "smtp[104]: 4XQZ1z2OUT: to=<bob@voorbeeld.test>, relay=mx.voorbeeld.test[203.0.113.9]:25, delay=1.2, delays=0.1/0/0.5/0.6, dsn=2.0.0, status=sent (250 2.0.0 OK queued as 9F2C1)"),
	pfx(8, "qmgr[50]: 4XQZ1z2OUT: removed"),
	pfx(9, "smtpd[101]: NOQUEUE: reject: RCPT from unknown[203.0.113.66]: 550 5.1.1 <nobody@klant.test>: Recipient address rejected: User unknown in virtual mailbox table; from=<x@spam.invalid> to=<nobody@klant.test> proto=ESMTP helo=<spam.invalid>"),
	pfx(10, "lmtp[105]: 4XQZ1z2LMT: to=<info@klant.test>, orig_to=<sales@klant.test>, relay=dovecot[172.20.0.5]:24, delay=0.2, delays=0.1/0/0/0.1, dsn=2.0.0, status=sent (250 2.0.0 <info@klant.test> Saved)"),
	pfx(11, "smtp[104]: 4XQZ1z2BNC: to=<gone@voorbeeld.test>, relay=mx.voorbeeld.test[203.0.113.9]:25, delay=1, delays=0/0/0.5/0.5, dsn=5.1.1, status=bounced (host mx.voorbeeld.test[203.0.113.9] said: 550 5.1.1 unknown user (in reply to RCPT TO command))"),
	pfx(12, "bounce[106]: 4XQZ1z2BNC: sender non-delivery notification: 4XQZ1z2NDR"),
	pfx(13, "postsuper[107]: 4XQZ1z2ABC: released from hold"),
	pfx(14, "postsuper[107]: 4XQZ1z2DEL: removed"),
	pfx(15, "cleanup[102]: 4XQZ1z2REJ: milter-reject: END-OF-MESSAGE from x[192.0.2.1]: 5.7.1 Spam message rejected; from=<a@klant.test> to=<b@voorbeeld.test> proto=ESMTP helo=<x>"),
	pfx(16, "pickup[108]: 4XQZ1z2PCK: uid=0 from=<root>"),
	pfx(17, "smtp[104]: 4XQZ1z2DEF: to=<c@voorbeeld.test>, relay=none, delay=30, delays=30/0/0/0, dsn=4.4.1, status=deferred (connect to mx.voorbeeld.test[203.0.113.9]:25: Connection timed out)"),
	pfx(18, "qmgr[50]: 4XQZ1z2EXP: from=<a@klant.test>, status=expired, returned to sender"),
	pfx(19, "smtpd[101]: connect from unknown[203.0.113.66]"), // niets voor de trace
	pfx(20, "anvil[109]: statistics: max connection rate 1/60s"),
	"garbage without timestamp",
}

func TestParsePostfixLines(t *testing.T) {
	var got []Event
	for _, l := range postfixLog {
		ts, rest, ok := splitDockerLine(l)
		if !ok {
			continue
		}
		if ev, ok := ParsePostfixLine(ts, rest); ok {
			got = append(got, ev)
		}
	}
	kinds := make([]string, len(got))
	for i, e := range got {
		kinds[i] = e.Kind
	}
	want := "connect,message_id,held,connect,message_id,queued,delivered,removed,rejected,delivered,bounced,bounce_notice,released,deleted,rejected,pickup,deferred,expired"
	if strings.Join(kinds, ",") != want {
		t.Fatalf("\n got %s\nwant %s", strings.Join(kinds, ","), want)
	}
	if e := got[0]; e.Client != "mx.deals.invalid[198.51.100.7]" || e.Authenticated || e.Service != "smtpd" || e.QueueID != "4XQZ1z2ABC" {
		t.Fatalf("%+v", e)
	}
	if e := got[2]; *e.Sender != "spam@deals.invalid" || e.Recipient != "info@klant.test" {
		t.Fatalf("%+v", e)
	}
	if e := got[3]; !e.Authenticated || e.Service != "submission" {
		t.Fatalf("%+v", e)
	}
	if e := got[5]; e.Size != 1520 || e.Nrcpt != 1 {
		t.Fatalf("%+v", e)
	}
	if e := got[6]; e.Recipient != "bob@voorbeeld.test" || e.DSN != "2.0.0" || e.Relay != "mx.voorbeeld.test[203.0.113.9]:25" || e.Detail != "250 2.0.0 OK queued as 9F2C1" {
		t.Fatalf("%+v", e)
	}
	if e := got[8]; e.QueueID != "" || e.DSN != "5.1.1" || e.Recipient != "nobody@klant.test" || e.Client != "unknown[203.0.113.66]" {
		t.Fatalf("%+v", e)
	}
	if e := got[9]; e.OrigTo != "sales@klant.test" {
		t.Fatalf("%+v", e)
	}
	if e := got[11]; e.NewQueueID != "4XQZ1z2NDR" {
		t.Fatalf("%+v", e)
	}
	if e := got[14]; e.DSN != "5.7.1" || e.Detail != "5.7.1 Spam message rejected" {
		t.Fatalf("%+v", e)
	}
}

func TestParseRspamdLine(t *testing.T) {
	l := `2026-11-29 10:00:03 #31(rspamd_proxy) <a1b2c3>; lua; rspamd.local.lua:200: PANEL_TRACE {"qid":"4XQZ1z2ABC","action":"quarantine","score":16.2,"symbols":["BAYES_SPAM(5.10)"],"subject":"You won","from":"Spam@Deals.invalid","rcpts":["Info@klant.test"],"msgid":"<abc@deals.invalid>","auth":false}`
	ev, ok := ParseRspamdLine(t0, l)
	if !ok || ev.Kind != "scanned" || ev.QueueID != "4XQZ1z2ABC" || ev.Action != "quarantine" || *ev.Score != 16.2 || ev.MessageID != "abc@deals.invalid" || *ev.Sender != "spam@deals.invalid" || ev.Recipients[0] != "info@klant.test" {
		t.Fatalf("%+v", ev)
	}
	if _, ok := ParseRspamdLine(t0, "rspamd: DNS resolver unbound (172.20.0.2)"); ok {
		t.Fatal("parsed noise")
	}
	if _, ok := ParseRspamdLine(t0, "PANEL_TRACE {broken"); ok {
		t.Fatal("parsed broken json")
	}
}

func TestEventsCursorAndLimit(t *testing.T) {
	s, fd := qService(t)
	rs := t0.Add(2500*time.Millisecond).Format(time.RFC3339Nano) + ` x; lua; PANEL_TRACE {"qid":"4XQZ1z2ABC","action":"quarantine"}`
	fd.Logs = map[string][]string{"panel-postfix": postfixLog, "panel-rspamd": {rs}, "panel-postfix-x": {pfx(1, "smtpd[1]: AAAAA1: client=a[192.0.2.1]")}}
	ctx := context.Background()
	all, err := s.Events(ctx, t0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(all.Events) != 19 || all.More || !all.Cursor.Equal(t0.Add(20*time.Second)) {
		t.Fatalf("%d %v %v", len(all.Events), all.More, all.Cursor)
	}
	if all.Events[2].Source != "rspamd" || all.Events[3].Kind != "held" { // op tijd gesorteerd
		t.Fatalf("%+v", all.Events[:4])
	}
	// In pagina's van 5: samen precies dezelfde gebeurtenissen, zonder dubbele.
	var seen []string
	cur := t0
	for i := 0; i < 20; i++ {
		p, err := s.Events(ctx, cur, 5)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range p.Events {
			seen = append(seen, fmt.Sprintf("%s/%s/%s", e.Time.Format(time.RFC3339Nano), e.Kind, e.QueueID))
		}
		cur = p.Cursor
		if !p.More {
			break
		}
	}
	if len(seen) != 19 {
		t.Fatalf("%d: %v", len(seen), seen)
	}
	// Na de cursor: niets nieuws.
	if p, _ := s.Events(ctx, all.Cursor, 0); len(p.Events) != 0 || !p.Cursor.Equal(all.Cursor) {
		t.Fatalf("%+v", p)
	}
}
