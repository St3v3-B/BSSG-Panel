package webmail_test

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"panel/daemon/internal/webmail"
	"panel/daemon/internal/webmail/webmailtest"
)

const box = "jan@panel.test"

type env struct {
	svc  *webmail.Service
	imap *webmailtest.IMAP
	smtp *webmailtest.SMTP
	exec *webmailtest.Exec
}

func setup(t *testing.T) *env {
	t.Helper()
	cert, pool := webmailtest.Cert(t)
	im := webmailtest.StartIMAP(t, cert)
	sm := webmailtest.StartSMTP(t, cert)
	ex := webmailtest.NewExec()
	im.AddMailbox(t, box)
	svc := webmail.New(webmail.Config{
		Hostname:       func() string { return webmailtest.Hostname },
		MasterPassword: func() string { return webmailtest.MasterPassword },
		IMAPAddr:       im.Addr, SubmissionAddr: sm.Addr,
		TLSConfig:      &tls.Config{RootCAs: pool},
		StatusInterval: 200 * time.Millisecond,
	}, ex, nil)
	t.Cleanup(svc.Close)
	return &env{svc: svc, imap: im, smtp: sm, exec: ex}
}

func ctx(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	return c
}

const plainMsg = `From: "Piet Puk" <piet@node1.test>
To: Jan <jan@panel.test>
Subject: =?utf-8?q?Caf=C3=A9_overleg?=
Date: Mon, 02 Nov 2026 10:00:00 +0100
Message-ID: <a1@node1.test>
Content-Type: text/plain; charset=iso-8859-1
Content-Transfer-Encoding: quoted-printable

Hallo Jan, het caf=E9 is morgen open.
> oud citaat
Groet
`

const mixedMsg = `From: piet@node1.test
To: jan@panel.test
Subject: Re: Café overleg
Date: Tue, 03 Nov 2026 10:00:00 +0100
Message-ID: <a2@node1.test>
In-Reply-To: <a1@node1.test>
References: <a0@node1.test> <a1@node1.test>
Authentication-Results: mail.panel.test; dkim=pass; spf=pass
List-Unsubscribe: <https://node1.test/unsub>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="M"

--M
Content-Type: multipart/alternative; boundary="A"

--A
Content-Type: text/plain; charset=utf-8

Platte tekst
--A
Content-Type: multipart/related; boundary="R"

--R
Content-Type: text/html; charset=utf-8

<html><head><style>p{}</style></head><body><p>Hallo <b>HTML</b></p><img src="cid:img1@x"></body></html>
--R
Content-Type: image/png
Content-ID: <img1@x>
Content-Transfer-Encoding: base64

iVBORw0KGgo=
--R--
--A--
--M
Content-Type: application/pdf; name="rapport.pdf"
Content-Disposition: attachment; filename="rapport.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJSVFT0YK
--M--
`

func TestFoldersAndMessages(t *testing.T) {
	e := setup(t)
	u1 := e.imap.Deliver(t, box, "INBOX", plainMsg)
	u2 := e.imap.Deliver(t, box, "INBOX", mixedMsg, imap.FlagSeen)

	fs, err := e.svc.Folders(ctx(t), box)
	if err != nil {
		t.Fatal(err)
	}
	if len(fs) != 5 || fs[0].Name != "INBOX" || fs[0].Total != 2 || fs[0].Unseen != 1 {
		t.Fatalf("folders %+v", fs)
	}
	uses := map[string]string{}
	for _, f := range fs {
		uses[f.Name] = f.SpecialUse
	}
	if uses["Sent"] != `\Sent` || uses["Trash"] != `\Trash` || uses["Junk"] != `\Junk` || uses["Drafts"] != `\Drafts` {
		t.Fatalf("special use %+v", uses)
	}

	l, err := e.svc.Messages(ctx(t), box, "INBOX", 0, 0, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Items) != 2 || l.Items[0].UID != uint32(u2) || l.Items[1].UID != uint32(u1) || l.NextCursor != nil {
		t.Fatalf("list %+v", l)
	}
	m1 := l.Items[1]
	if m1.Subject != "Café overleg" || m1.From.Name != "Piet Puk" || m1.From.Address != "piet@node1.test" || m1.MessageID != "a1@node1.test" {
		t.Fatalf("summary %+v", m1)
	}
	if m1.Preview != "Hallo Jan, het café is morgen open. Groet" {
		t.Fatalf("preview %q", m1.Preview)
	}
	m2 := l.Items[0]
	if !m2.HasAttachments || m2.InReplyTo != "a1@node1.test" || strings.Join(m2.References, ",") != "a0@node1.test,a1@node1.test" || m2.Preview != "Platte tekst" {
		t.Fatalf("summary2 %+v", m2)
	}
	if len(m2.Flags) != 1 || m2.Flags[0] != `\Seen` {
		t.Fatalf("flags %v", m2.Flags)
	}

	// Paginering.
	p1, err := e.svc.Messages(ctx(t), box, "INBOX", 0, 1, "")
	if err != nil || len(p1.Items) != 1 || p1.NextCursor == nil || *p1.NextCursor != uint32(u2) {
		t.Fatalf("page1 %+v %v", p1, err)
	}
	p2, err := e.svc.Messages(ctx(t), box, "INBOX", *p1.NextCursor, 1, "")
	if err != nil || len(p2.Items) != 1 || p2.Items[0].UID != uint32(u1) || p2.NextCursor != nil {
		t.Fatalf("page2 %+v %v", p2, err)
	}

	// Zoeken.
	for q, want := range map[string]int{"subject:overleg": 2, "has:attachment": 1, "from:piet": 2, "is:unread": 1, "morgen": 1, "-morgen": 1, `subject:"Re: Café"`: 1, "before:2000-01-01": 0} {
		r, err := e.svc.Messages(ctx(t), box, "INBOX", 0, 0, q)
		if err != nil || len(r.Items) != want {
			t.Errorf("search %q: %d items, err %v", q, len(r.Items), err)
		}
	}
	if _, err := e.svc.Messages(ctx(t), box, "INBOX", 0, 0, "before:gisteren"); !errors.Is(err, webmail.ErrInvalid) {
		t.Fatalf("bad date: %v", err)
	}

	// Bericht openen.
	msg, err := e.svc.Message(ctx(t), box, "INBOX", uint32(u2))
	if err != nil {
		t.Fatal(err)
	}
	if msg.Text != "Platte tekst" || !strings.Contains(msg.HTML, "<b>HTML</b>") || msg.Headers.AuthResults == "" || msg.Headers.ListUnsubscribe != "<https://node1.test/unsub>" {
		t.Fatalf("message %+v", msg)
	}
	if len(msg.Attachments) != 2 {
		t.Fatalf("attachments %+v", msg.Attachments)
	}
	img, pdf := msg.Attachments[0], msg.Attachments[1]
	if img.Part != "1.2.2" || img.ContentID != "img1@x" || !img.Inline || img.ContentType != "image/png" {
		t.Fatalf("img %+v", img)
	}
	if pdf.Part != "2" || pdf.Filename != "rapport.pdf" || pdf.Inline || pdf.Size != 15 {
		t.Fatalf("pdf %+v", pdf)
	}
	// \Seen niet automatisch gezet.
	m, _ := e.svc.Message(ctx(t), box, "INBOX", uint32(u1))
	if len(m.Flags) != 0 || !strings.Contains(m.Text, "café") {
		t.Fatalf("plain %+v", m)
	}

	var buf bytes.Buffer
	var meta webmail.AttachmentMeta
	err = e.svc.Attachment(ctx(t), box, "INBOX", uint32(u2), pdf.Part, func(am webmail.AttachmentMeta) io.Writer { meta = am; return &buf })
	if err != nil || buf.String() != "%PDF-1.4\n%%EOF\n" || meta.Filename != "rapport.pdf" || meta.ContentType != "application/pdf" {
		t.Fatalf("attachment %q %+v %v", buf.String(), meta, err)
	}
	if err := e.svc.Attachment(ctx(t), box, "INBOX", uint32(u2), "9", func(webmail.AttachmentMeta) io.Writer { return io.Discard }); !errors.Is(err, webmail.ErrNotFound) {
		t.Fatalf("missing part: %v", err)
	}
	if _, err := e.svc.Message(ctx(t), box, "INBOX", 999); !errors.Is(err, webmail.ErrNotFound) {
		t.Fatalf("missing uid: %v", err)
	}
	if _, err := e.svc.Messages(ctx(t), box, "Bestaatniet", 0, 0, ""); !errors.Is(err, webmail.ErrNotFound) {
		t.Fatalf("missing folder: %v", err)
	}
}

func TestValidation(t *testing.T) {
	e := setup(t)
	c := ctx(t)
	for _, mb := range []string{"", "Jan@panel.test", "jan*x@panel.test", "jan@panel", "a b@panel.test"} {
		if _, err := e.svc.Folders(c, mb); !errors.Is(err, webmail.ErrInvalid) {
			t.Errorf("mailbox %q: %v", mb, err)
		}
	}
	for _, f := range []string{"", "*", "IN%", "a\x00b", "a\nb", "../x", "/x", "x/", "a//b"} {
		if err := webmail.ValidateFolder(f); err == nil {
			t.Errorf("folder %q accepted", f)
		}
	}
	for _, f := range []string{"INBOX", "Archief/2026", "Klanten.Groot", "Zaken & Co"} {
		if err := webmail.ValidateFolder(f); err != nil {
			t.Errorf("folder %q: %v", f, err)
		}
	}
	for _, p := range []string{"", "0", "1..2", "1.a", "-1", "1.0"} {
		if _, err := webmail.ParsePart(p); err == nil {
			t.Errorf("part %q accepted", p)
		}
	}
	if err := e.svc.SetFlags(c, box, "INBOX", []uint32{1}, []string{`\Deleted`}, nil); !errors.Is(err, webmail.ErrInvalid) {
		t.Errorf("deleted flag: %v", err)
	}
	if err := e.svc.SetFlags(c, box, "INBOX", nil, []string{`\Seen`}, nil); !errors.Is(err, webmail.ErrInvalid) {
		t.Errorf("no uids: %v", err)
	}
	if err := e.svc.SetFlags(c, box, "INBOX", []uint32{0}, []string{`\Seen`}, nil); !errors.Is(err, webmail.ErrInvalid) {
		t.Errorf("uid 0: %v", err)
	}
	if err := e.svc.DeleteFolder(c, box, "INBOX"); !errors.Is(err, webmail.ErrInvalid) {
		t.Errorf("delete inbox: %v", err)
	}
}

func TestAuthAndNotRunning(t *testing.T) {
	cert, pool := webmailtest.Cert(t)
	im := webmailtest.StartIMAP(t, cert)
	im.AddMailbox(t, box)
	mk := func(addr, pw, host string) *webmail.Service {
		s := webmail.New(webmail.Config{
			Hostname: func() string { return host }, MasterPassword: func() string { return pw },
			IMAPAddr: addr, TLSConfig: &tls.Config{RootCAs: pool}, DialTimeout: 2 * time.Second,
		}, nil, nil)
		t.Cleanup(s.Close)
		return s
	}
	if _, err := mk(im.Addr, "wrong", webmailtest.Hostname).Folders(ctx(t), box); !errors.Is(err, webmail.ErrAuth) {
		t.Fatalf("wrong password: %v", err)
	}
	if _, err := mk(im.Addr, "", webmailtest.Hostname).Folders(ctx(t), box); !errors.Is(err, webmail.ErrNotConfigured) {
		t.Fatalf("no password: %v", err)
	}
	// Certificaat voor een andere naam: TLS-fout (geen login).
	if _, err := mk(im.Addr, webmailtest.MasterPassword, "other.panel.test").Folders(ctx(t), box); err == nil {
		t.Fatal("wrong server name accepted")
	}
	if _, err := mk("127.0.0.1:1", webmailtest.MasterPassword, webmailtest.Hostname).Folders(ctx(t), box); !errors.Is(err, webmail.ErrNotRunning) {
		t.Fatalf("closed port: %v", err)
	}
}

func TestFlagsMoveDelete(t *testing.T) {
	e := setup(t)
	c := ctx(t)
	u1 := e.imap.Deliver(t, box, "INBOX", plainMsg)
	u2 := e.imap.Deliver(t, box, "INBOX", mixedMsg)
	if err := e.svc.SetFlags(c, box, "INBOX", []uint32{uint32(u1), uint32(u2)}, []string{`\Seen`, `\Flagged`, "$Forwarded"}, nil); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.SetFlags(c, box, "INBOX", []uint32{uint32(u2)}, nil, []string{`\Flagged`}); err != nil {
		t.Fatal(err)
	}
	l, _ := e.svc.Messages(c, box, "INBOX", 0, 0, "is:starred")
	if len(l.Items) != 1 || l.Items[0].UID != uint32(u1) {
		t.Fatalf("starred %+v", l.Items)
	}
	if err := e.svc.Move(c, box, "INBOX", []uint32{uint32(u1)}, "Junk"); err != nil {
		t.Fatal(err)
	}
	junk, _ := e.svc.Messages(c, box, "Junk", 0, 0, "")
	if len(junk.Items) != 1 || junk.Items[0].Subject != "Café overleg" {
		t.Fatalf("junk %+v", junk.Items)
	}
	// Verwijderen = naar Trash; in Trash definitief.
	if err := e.svc.Delete(c, box, "INBOX", []uint32{uint32(u2)}); err != nil {
		t.Fatal(err)
	}
	trash, _ := e.svc.Messages(c, box, "Trash", 0, 0, "")
	inbox, _ := e.svc.Messages(c, box, "INBOX", 0, 0, "")
	if len(trash.Items) != 1 || len(inbox.Items) != 0 {
		t.Fatalf("trash %d inbox %d", len(trash.Items), len(inbox.Items))
	}
	if err := e.svc.Delete(c, box, "Trash", []uint32{trash.Items[0].UID}); err != nil {
		t.Fatal(err)
	}
	trash, _ = e.svc.Messages(c, box, "Trash", 0, 0, "")
	if len(trash.Items) != 0 {
		t.Fatalf("trash after expunge %+v", trash.Items)
	}
	// Mappen.
	if err := e.svc.CreateFolder(c, box, "Klanten"); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.RenameFolder(c, box, "Klanten", "Klanten 2026"); err != nil {
		t.Fatal(err)
	}
	fs, _ := e.svc.Folders(c, box)
	found := false
	for _, f := range fs {
		found = found || f.Name == "Klanten 2026"
	}
	if !found {
		t.Fatalf("renamed folder missing: %+v", fs)
	}
	if err := e.svc.DeleteFolder(c, box, "Klanten 2026"); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.DeleteFolder(c, box, "Klanten 2026"); !errors.Is(err, webmail.ErrNotFound) {
		t.Fatalf("delete twice: %v", err)
	}
}

func TestSendAndDraft(t *testing.T) {
	e := setup(t)
	c := ctx(t)
	att := base64.StdEncoding.EncodeToString([]byte("hallo bijlage"))
	o := webmail.Outgoing{
		Mailbox: box,
		From:    webmail.AddrIn{Name: "Jan Jänsen", Address: "info@panel.test"},
		To:      []webmail.AddrIn{{Address: "piet@node1.test", Name: "Piet"}},
		Cc:      []webmail.AddrIn{{Address: "klaas@node1.test"}},
		Bcc:     []webmail.AddrIn{{Address: "geheim@node1.test"}},
		Subject: "Offerte — één", HTML: "<p>Hoi <b>Piet</b></p><img src=\"cid:logo1\">",
		InReplyTo:  "<a1@node1.test>",
		References: []string{"a0@node1.test"},
		Attachments: []webmail.OutAttachment{
			{Filename: "../../offerte.txt", ContentType: "text/plain", DataBase64: att},
			{Filename: "logo.png", ContentType: "image/png", DataBase64: base64.StdEncoding.EncodeToString([]byte{0x89, 'P', 'N', 'G'}), ContentID: "logo1"},
		},
	}
	res, err := e.svc.Send(c, o)
	if err != nil {
		t.Fatal(err)
	}
	if !res.SavedSent || !strings.HasSuffix(res.MessageID, "@"+webmailtest.Hostname) {
		t.Fatalf("result %+v", res)
	}
	msgs := e.smtp.Messages()
	if len(msgs) != 1 {
		t.Fatalf("smtp %d", len(msgs))
	}
	sm := msgs[0]
	if !sm.TLS || sm.AuthUser != box+"*panel-webmail" || sm.From != "info@panel.test" || strings.Join(sm.Rcpt, ",") != "piet@node1.test,klaas@node1.test,geheim@node1.test" {
		t.Fatalf("smtp %+v", sm)
	}
	d := sm.Data
	for _, want := range []string{"Message-Id: <" + res.MessageID + ">", "In-Reply-To: <a1@node1.test>", "References: <a0@node1.test> <a1@node1.test>",
		"multipart/mixed", "multipart/alternative", "multipart/related", `filename=offerte.txt`, "Content-Id: <logo1>", "=?utf-8?", "Date: "} {
		if !strings.Contains(d, want) {
			t.Errorf("missing %q in\n%s", want, d)
		}
	}
	if strings.Contains(strings.ToLower(d), "geheim@") {
		t.Fatalf("bcc leaked into headers:\n%s", d)
	}
	// Kopie in Sent, als gelezen; Bcc niet in de headers.
	sent, err := e.svc.Messages(c, box, "Sent", 0, 0, "")
	if err != nil || len(sent.Items) != 1 || sent.Items[0].Subject != "Offerte — één" || sent.Items[0].Flags[0] != `\Seen` || sent.Items[0].MessageID != res.MessageID {
		t.Fatalf("sent %+v %v", sent.Items, err)
	}
	full, err := e.svc.Message(c, box, "Sent", sent.Items[0].UID)
	if err != nil || !strings.Contains(full.Text, "Hoi Piet") || len(full.Attachments) != 2 || full.From.Name != "Jan Jänsen" {
		t.Fatalf("sent message %+v %v", full, err)
	}

	// Ontvanger geweigerd → smtp_error, niets in Sent.
	e.smtp.RejectRcpt = "piet@node1.test"
	_, err = e.svc.Send(c, webmail.Outgoing{Mailbox: box, To: []webmail.AddrIn{{Address: "piet@node1.test"}}, Text: "x"})
	var se *webmail.SMTPError
	if !errors.As(err, &se) || !strings.Contains(se.Msg, "550") {
		t.Fatalf("rejected rcpt: %v", err)
	}
	if _, err := e.svc.Send(c, webmail.Outgoing{Mailbox: box, Text: "x"}); !errors.Is(err, webmail.ErrInvalid) {
		t.Fatalf("no rcpt: %v", err)
	}
	if _, err := e.svc.Send(c, webmail.Outgoing{Mailbox: box, To: []webmail.AddrIn{{Address: "x@y.test\r\nBcc: z@y.test"}}}); !errors.Is(err, webmail.ErrInvalid) {
		t.Fatalf("header injection: %v", err)
	}
	big := base64.StdEncoding.EncodeToString(make([]byte, 26<<20))
	if _, err := e.svc.Send(c, webmail.Outgoing{Mailbox: box, To: []webmail.AddrIn{{Address: "a@node1.test"}}, Attachments: []webmail.OutAttachment{{Filename: "x", DataBase64: big}}}); !errors.Is(err, webmail.ErrTooLarge) {
		t.Fatalf("too large: %v", err)
	}

	// Concepten: replace_uid vervangt.
	d1, err := e.svc.SaveDraft(c, webmail.Outgoing{Mailbox: box, Subject: "concept 1", Text: "eerste", Bcc: []webmail.AddrIn{{Address: "geheim@node1.test"}}})
	if err != nil || d1 == 0 {
		t.Fatalf("draft %d %v", d1, err)
	}
	d2, err := e.svc.SaveDraft(c, webmail.Outgoing{Mailbox: box, Subject: "concept 2", Text: "tweede", ReplaceUID: d1})
	if err != nil || d2 == 0 || d2 == d1 {
		t.Fatalf("draft2 %d %v", d2, err)
	}
	drafts, _ := e.svc.Messages(c, box, "Drafts", 0, 0, "")
	if len(drafts.Items) != 1 || drafts.Items[0].UID != d2 || drafts.Items[0].Subject != "concept 2" {
		t.Fatalf("drafts %+v", drafts.Items)
	}
}

func TestLearnAndVacation(t *testing.T) {
	e := setup(t)
	c := ctx(t)
	u := e.imap.Deliver(t, box, "INBOX", plainMsg)
	if err := e.svc.Learn(c, box, "INBOX", []uint32{uint32(u)}, "spam"); err != nil {
		t.Fatal(err)
	}
	calls := e.exec.CallList()
	if len(calls) != 1 || calls[0] != "rspamc learn_spam" || !strings.Contains(e.exec.Stdins[0], "Message-ID: <a1@node1.test>") {
		t.Fatalf("calls %v", calls)
	}
	if err := e.svc.Learn(c, box, "INBOX", []uint32{uint32(u)}, "eggs"); !errors.Is(err, webmail.ErrInvalid) {
		t.Fatal(err)
	}

	v, err := e.svc.GetVacation(c, box)
	if err != nil || v.Enabled {
		t.Fatalf("initial %+v %v", v, err)
	}
	from, to := "2026-12-20", "2027-01-04"
	in := webmail.Vacation{Enabled: true, Subject: `Afwezig "kerst"`, Body: "Ik ben weg.\nGroet", FromDate: &from, ToDate: &to, Addresses: []string{"info@panel.test"}}
	if err := e.svc.PutVacation(c, box, in); err != nil {
		t.Fatal(err)
	}
	script := e.exec.ScriptOf(box, "vacation")
	for _, want := range []string{`require ["vacation", "date", "relational"];`, `currentdate :value "ge" "date" "2026-12-20"`, `currentdate :value "le" "date" "2027-01-04"`,
		`vacation :days 1 :subject "Afwezig \"kerst\"" :addresses ["jan@panel.test", "info@panel.test"] "Ik ben weg.` + "\nGroet\";"} {
		if !strings.Contains(script, want) {
			t.Errorf("missing %q in\n%s", want, script)
		}
	}
	v, err = e.svc.GetVacation(c, box)
	if err != nil || !v.Enabled || v.Subject != `Afwezig "kerst"` || *v.ToDate != to || v.Body != "Ik ben weg.\nGroet" {
		t.Fatalf("get %+v %v", v, err)
	}
	in.Enabled = false
	if err := e.svc.PutVacation(c, box, in); err != nil {
		t.Fatal(err)
	}
	if v, _ = e.svc.GetVacation(c, box); v.Enabled || v.Subject == "" {
		t.Fatalf("disabled %+v", v)
	}
	if err := e.svc.DeleteVacation(c, box); err != nil {
		t.Fatal(err)
	}
	if e.exec.ScriptOf(box, "vacation") != "" {
		t.Fatal("script not deleted")
	}
	bad := "2026-13-01"
	if err := e.svc.PutVacation(c, box, webmail.Vacation{Enabled: true, Body: "x", FromDate: &bad}); !errors.Is(err, webmail.ErrInvalid) {
		t.Fatal(err)
	}
	if err := e.svc.PutVacation(c, box, webmail.Vacation{Enabled: true}); !errors.Is(err, webmail.ErrInvalid) {
		t.Fatal(err)
	}
}

func TestWatch(t *testing.T) {
	e := setup(t)
	u0 := e.imap.Deliver(t, box, "INBOX", plainMsg)
	wctx, cancel := context.WithCancel(context.Background())
	var mu sync.Mutex
	var evs []webmail.Event
	got := make(chan struct{}, 100)
	done := make(chan error, 1)
	go func() {
		done <- e.svc.Watch(wctx, box, func(ev webmail.Event) {
			mu.Lock()
			evs = append(evs, ev)
			mu.Unlock()
			got <- struct{}{}
		})
	}()
	wait := func(pred func(webmail.Event) bool) webmail.Event {
		t.Helper()
		deadline := time.After(10 * time.Second)
		for {
			mu.Lock()
			for _, ev := range evs {
				if pred(ev) {
					mu.Unlock()
					return ev
				}
			}
			mu.Unlock()
			select {
			case <-got:
			case <-deadline:
				mu.Lock()
				defer mu.Unlock()
				t.Fatalf("event not seen; got %v", evs)
			}
		}
	}
	wait(func(ev webmail.Event) bool {
		return ev["event"] == "folder_counts" && ev["folder"] == "INBOX" && ev["total"] == uint32(1)
	})
	wait(func(ev webmail.Event) bool { return ev["event"] == "folder_counts" && ev["folder"] == "Junk" })

	// Nieuwe mail via APPEND (zoals een aflevering door Dovecot).
	u1 := e.imap.Deliver(t, box, "INBOX", mixedMsg)
	wait(func(ev webmail.Event) bool {
		return ev["event"] == "new_mail" && ev["uid"] == uint32(u1) && ev["folder"] == "INBOX"
	})
	wait(func(ev webmail.Event) bool {
		return ev["event"] == "folder_counts" && ev["folder"] == "INBOX" && ev["total"] == uint32(2) && ev["unseen"] == uint32(2)
	})

	// Vlaggen van een andere verbinding.
	if err := e.svc.SetFlags(ctx(t), box, "INBOX", []uint32{uint32(u0)}, []string{`\Seen`}, nil); err != nil {
		t.Fatal(err)
	}
	wait(func(ev webmail.Event) bool { return ev["event"] == "flags" && ev["uid"] == uint32(u0) })

	// Verplaatsen → expunge in INBOX, telling in Trash via STATUS.
	if err := e.svc.Delete(ctx(t), box, "INBOX", []uint32{uint32(u0)}); err != nil {
		t.Fatal(err)
	}
	wait(func(ev webmail.Event) bool { return ev["event"] == "expunge" && ev["uid"] == uint32(u0) })
	wait(func(ev webmail.Event) bool {
		return ev["event"] == "folder_counts" && ev["folder"] == "Trash" && ev["total"] == uint32(1)
	})

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Watch did not stop")
	}
}

func TestParseSearch(t *testing.T) {
	c, err := webmail.ParseSearch(`from:"Piet Puk" subject:offerte has:attachment after:2026-01-01 before:2026-02-01 rapport`, time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Header) != 2 || c.Header[0].Value != "Piet Puk" || c.Header[1].Key != "Subject" || len(c.Or) != 1 || c.Text[0] != "rapport" ||
		c.Since.Format("2006-01-02") != "2026-01-01" || c.Before.Format("2006-01-02") != "2026-02-01" {
		t.Fatalf("%+v", c)
	}
	if _, err := webmail.ParseSearch("has:kat", time.UTC); err == nil {
		t.Fatal("has:kat accepted")
	}
	if _, err := webmail.ParseSearch("a\x01b", time.UTC); err == nil {
		t.Fatal("control char accepted")
	}
}

func TestVacationSieveEscapes(t *testing.T) {
	s := webmail.VacationSieve("jan@panel.test", webmail.Vacation{Enabled: true, Subject: `a\b"c`, Body: "x\";\ndiscard;"})
	if !strings.Contains(s, `:subject "a\\b\"c"`) || !strings.Contains(s, `"x\";`+"\n"+`discard;";`) || strings.Contains(s, `"date"`) {
		t.Fatalf("%s", s)
	}
}
