package mail

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/engine"
)

const tlsJSONSample = `{
  "organization-name": "Reporter One",
  "date-range": {"start-datetime": "2026-11-01T00:00:00Z", "end-datetime": "2026-11-01T23:59:59Z"},
  "contact-info": "smtp-tls-reporting@reporter.test",
  "report-id": "2026-11-01T00:00:00Z_klant.test",
  "policies": [{
    "policy": {"policy-type": "sts", "policy-string": ["version: STSv1", "mode: testing", "mx: mail.panel.test", "max_age: 86400"], "policy-domain": "Klant.Test", "mx-host": ["mail.panel.test"]},
    "summary": {"total-successful-session-count": 120, "total-failure-session-count": 3},
    "failure-details": [{"result-type": "certificate-expired", "sending-mta-ip": "198.51.100.7", "receiving-mx-hostname": "mail.panel.test.", "receiving-ip": "203.0.113.10", "failed-session-count": 3, "additional-information": "x\u0001y"}]
  }]
}`

func gzb(b []byte) []byte {
	var out bytes.Buffer
	w := gzip.NewWriter(&out)
	_, _ = w.Write(b)
	_ = w.Close()
	return out.Bytes()
}

func tlsMessage(att []byte, ct string) []byte {
	enc := base64.StdEncoding.EncodeToString(att)
	return []byte("From: noreply@reporter.test\r\nTo: tls-reports@mail.panel.test\r\nSubject: Report Domain: klant.test\r\nMIME-Version: 1.0\r\n" +
		"Content-Type: multipart/report; report-type=tlsrpt; boundary=\"b1\"\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\nThis is a report.\r\n--b1\r\n" +
		"Content-Type: " + ct + "\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename=\"reporter.test!klant.test!1!2!001.json.gz\"\r\n\r\n" + enc + "\r\n--b1--\r\n")
}

func TestParseTLSMessage(t *testing.T) {
	reps, err := ParseTLSMessage(tlsMessage(gzb([]byte(tlsJSONSample)), "application/tlsrpt+gzip"))
	if err != nil || len(reps) != 1 {
		t.Fatalf("%v %+v", err, reps)
	}
	r := reps[0]
	if r.OrgName != "Reporter One" || r.Domain != "klant.test" || r.Policies[0].Success != 120 || r.Policies[0].Failure != 3 || r.Policies[0].Type != "sts" {
		t.Fatalf("%+v", r)
	}
	f := r.Policies[0].Failures[0]
	if f.ResultType != "certificate-expired" || f.SendingMTAIP != "198.51.100.7" || f.ReceivingMXHostname != "mail.panel.test" || f.Count != 3 || f.Reason != "x y" {
		t.Fatalf("%+v", f)
	}
	// Plain JSON als bijlage.
	if reps, err := ParseTLSMessage(tlsMessage([]byte(tlsJSONSample), "application/tlsrpt+json")); err != nil || len(reps) != 1 {
		t.Fatalf("json: %v", err)
	}
}

func TestParseTLSInvalid(t *testing.T) {
	bad := []string{
		`{"organization-name":"x","report-id":"1","date-range":{"start-datetime":"2026-11-02T00:00:00Z","end-datetime":"2026-11-01T00:00:00Z"},"policies":[{"policy":{"policy-type":"sts","policy-domain":"klant.test"}}]}`,
		`{"organization-name":"x","report-id":"1","date-range":{"start-datetime":"2026-11-01T00:00:00Z","end-datetime":"2026-11-02T00:00:00Z"},"policies":[]}`,
		`{"organization-name":"x","report-id":"1","date-range":{"start-datetime":"2026-11-01T00:00:00Z","end-datetime":"2026-11-02T00:00:00Z"},"policies":[{"policy":{"policy-type":"sts","policy-domain":"not a domain"}}]}`,
		`{"organization-name":"x","report-id":"1","date-range":{"start-datetime":"2026-11-01T00:00:00Z","end-datetime":"2026-11-02T00:00:00Z"},"policies":[{"policy":{"policy-type":"sts","policy-domain":"klant.test"},"summary":{"total-successful-session-count":-1}}]}`,
		`not json`,
	}
	for _, b := range bad {
		if _, err := ParseTLSJSON([]byte(b)); err == nil {
			t.Fatalf("accepted %s", b)
		}
	}
	// Gzip-bom: uitgepakt groter dan de limiet.
	big := gzb(bytes.Repeat([]byte(" "), TLSMaxJSON+10))
	if _, err := ParseTLSAttachment(big); err == nil {
		t.Fatal("gzip bomb accepted")
	}
	// Geen bijlage.
	if _, err := ParseTLSMessage([]byte("Subject: x\r\nContent-Type: text/plain\r\n\r\nhello\r\n")); err == nil {
		t.Fatal("message without report accepted")
	}
}

func TestTLSFetchAck(t *testing.T) {
	fd := NewFakeDocker()
	fd.Add(engine.ContainerSummary{ID: "pf", Name: "panel-postfix", State: "running", Labels: map[string]string{"panel.managed": "true", "panel.instance": "main", "panel.role": "mail"}})
	fd.Files["panel-postfix"] = map[string]string{
		TLSRPTDir + "/1.a.eml": string(tlsMessage(gzb([]byte(tlsJSONSample)), "application/tlsrpt+gzip")),
		TLSRPTDir + "/2.b.eml": "Subject: x\r\n\r\nnothing",
	}
	s := New(Config{Hostname: "mail.panel.test", EnvFile: "/nonexistent"}, fd, nil)
	ctx := context.Background()
	b, err := s.TLSFetch(ctx, 10)
	if err != nil || len(b.Messages) != 2 || len(b.Messages[0].Reports) != 1 || b.Messages[1].Error == "" {
		t.Fatalf("%v %+v", err, b)
	}
	if err := s.TLSAck(ctx, []string{"1.a.eml", "2.b.eml"}); err != nil {
		t.Fatal(err)
	}
	if len(fd.Files["panel-postfix"]) != 0 {
		t.Fatalf("not removed: %v", fd.Files["panel-postfix"])
	}
	if err := s.TLSAck(ctx, []string{"../etc/passwd"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("path accepted: %v", err)
	}
}

func TestRenderListsMap(t *testing.T) {
	got, err := RenderListsMap([]MailList{{Address: "Team@Klant.test", Members: []string{"b@klant.test", "a@extern.test"}}})
	if err != nil {
		t.Fatal(err)
	}
	want := "# managed by panel-daemon: <list> (members only) and <list>:<member>\nteam@klant.test\nteam@klant.test:a@extern.test\nteam@klant.test:b@klant.test\n"
	if got != want {
		t.Fatalf("%q", got)
	}
	if _, err := RenderListsMap([]MailList{{Address: "x@klant.test", Members: []string{"bad address"}}}); !errors.Is(err, ErrInvalid) {
		t.Fatal("invalid member accepted")
	}
}

func TestFoldersAndACL(t *testing.T) {
	fd := NewFakeDocker()
	fd.Add(engine.ContainerSummary{ID: "dc", Name: "panel-dovecot", State: "running", Labels: map[string]string{"panel.managed": "true", "panel.instance": "main", "panel.role": "mail"}})
	acl := map[string][]string{"INBOX": {"user=old@klant.test"}}
	fd.Handler = func(_ string, argv []string, _ string) (string, string, int, bool) {
		j := strings.Join(argv, " ")
		switch {
		case strings.HasPrefix(j, "doveadm -f tab mailbox status -u info@klant.test messages *"):
			return "mailbox\tmessages\nSent\t3\nINBOX\t10\nShared/x@klant.test/INBOX\t1\nArchief/2024\t5\n", "", 0, true
		case strings.HasPrefix(j, "doveadm -f tab acl get"):
			out := "ID\tGlobal\tRights\nowner\t\tadmin\n"
			for _, id := range acl[argv[7]] {
				out += id + "\t\tlookup read\n"
			}
			return out, "", 0, true
		case strings.HasPrefix(j, "doveadm -f tab mailbox status -u nobody@klant.test"):
			return "", "unknown user", 67, true
		}
		return "", "", 0, true
	}
	s := New(Config{Hostname: "mail.panel.test", EnvFile: "/nonexistent"}, fd, nil)
	ctx := context.Background()
	f, err := s.Folders(ctx, "info@klant.test")
	if err != nil || len(f) != 3 || f[0].Name != "INBOX" || *f[0].Messages != 10 || f[1].Name != "Archief/2024" {
		t.Fatalf("%v %+v", err, f)
	}
	if _, err := s.Folders(ctx, "nobody@klant.test"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown user: %v", err)
	}
	if err := s.PutACL(ctx, "info@klant.test", []ACLMember{{Address: "anna@klant.test", Rights: "read"}, {Address: "bob@klant.test", Rights: "write"}}); err != nil {
		t.Fatal(err)
	}
	var cmds []string
	for _, c := range fd.Calls() {
		if c.Argv[0] == "doveadm" && (c.Argv[1] == "acl") {
			cmds = append(cmds, strings.Join(c.Argv, " "))
		}
	}
	joined := strings.Join(cmds, "\n")
	for _, want := range []string{
		"doveadm acl delete -u info@klant.test INBOX user=old@klant.test",
		"doveadm acl set -u info@klant.test INBOX user=anna@klant.test lookup read write-seen",
		"doveadm acl set -u info@klant.test Archief/2024 user=bob@klant.test lookup read write write-seen write-deleted insert post expunge create delete",
		"doveadm acl recalc -u info@klant.test",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in\n%s", want, joined)
		}
	}
	if err := s.PutACL(ctx, "info@klant.test", []ACLMember{{Address: "info@klant.test", Rights: "read"}}); !errors.Is(err, ErrInvalid) {
		t.Fatal("owner as member accepted")
	}
	if err := s.PutACL(ctx, "info@klant.test", []ACLMember{{Address: "a@klant.test", Rights: "admin"}}); !errors.Is(err, ErrInvalid) {
		t.Fatal("unknown rights accepted")
	}
}

func TestValidFolderAndMaildirName(t *testing.T) {
	for _, ok := range []string{"INBOX", "Sent", "Archief/2024", "Prullenbak", "Één & twee"} {
		if !ValidFolder(ok) {
			t.Fatalf("rejected %q", ok)
		}
	}
	for _, bad := range []string{"", "/x", "x/", "a//b", ".hidden", "a/../b", "-o", "a*", "a%", "a\nb", " x"} {
		if ValidFolder(bad) {
			t.Fatalf("accepted %q", bad)
		}
	}
	cases := map[string]string{"INBOX": "", "Sent": ".Sent", "Archief/2024": ".Archief.2024", "Één & twee": ".&AMkA6Q-n &- twee", "Entwürfe": ".Entw&APw-rfe"}
	for in, want := range cases {
		if got := MaildirName(in); got != want {
			t.Fatalf("%q: got %q want %q", in, got, want)
		}
	}
}

func TestParseImapsync(t *testing.T) {
	p := &ImportProgress{}
	for _, l := range []string{
		"Host1 Nb folders:                   4 folders",
		"Host1: folder [INBOX] has 12 messages in total (mailbox status)",
		"Host1: folder [Sent] has 3 messages in total (mailbox status)",
		"Folder    1/4 [INBOX]                             -> [INBOX]",
		"msg INBOX/1 {2048}            copied to INBOX/5          0.05 msgs/s  1.000 KiB/s",
		"msg INBOX/2 {1000}            copied to INBOX/6          0.05 msgs/s  1.000 KiB/s",
		"Folder    2/4 [Sent]                              -> [Sent]",
	} {
		parseImapsyncLine(l, p)
	}
	if p.FoldersTotal != 4 || p.FoldersDone != 2 || p.MessagesTotal != 15 || p.MessagesTransferred != 2 || p.BytesTransferred != 3048 {
		t.Fatalf("%+v", p)
	}
	for _, l := range []string{"Messages transferred           : 14 ", "Messages skipped               : 1 ", "Total bytes transferred        : 99999 (97.655 KiB)"} {
		parseImapsyncLine(l, p)
	}
	if p.MessagesTransferred != 14 || p.MessagesSkipped != 1 || p.BytesTransferred != 99999 {
		t.Fatalf("%+v", p)
	}
	if e := imapsyncError("Host1: ok\nHost1 failure: Error login on [imap.oldprovider.test] with user [x] auth [LOGIN]: 2 NO [AUTHENTICATIONFAILED]\nExiting with return value 16\n"); !strings.Contains(e, "Error login") {
		t.Fatalf("%q", e)
	}
}

func TestJobs(t *testing.T) {
	s := New(Config{EnvFile: "/nonexistent"}, NewFakeDocker(), nil)
	block := make(chan struct{})
	if err := s.startJob(JobBackup, 7, time.Minute, func(ctx context.Context, j *job) error {
		select {
		case <-block:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.startJob(JobBackup, 7, time.Minute, func(context.Context, *job) error { return nil }); !errors.Is(err, ErrBusy) {
		t.Fatalf("second start: %v", err)
	}
	if st, ok := s.Job(JobBackup, 7); !ok || st.State != "running" {
		t.Fatalf("%+v", st)
	}
	close(block)
	s.WaitJobs()
	if st, _ := s.Job(JobBackup, 7); st.State != "completed" || st.FinishedAt == nil {
		t.Fatalf("%+v", st)
	}
	// Annuleren.
	_ = s.startJob(JobImport, 8, time.Minute, func(ctx context.Context, j *job) error { <-ctx.Done(); return ctx.Err() })
	if !s.CancelJob(JobImport, 8) {
		t.Fatal("cancel")
	}
	s.WaitJobs()
	if st, _ := s.Job(JobImport, 8); st.State != "cancelled" {
		t.Fatalf("%+v", st)
	}
	// Fout.
	_ = s.startJob(JobRestore, 9, time.Minute, func(context.Context, *job) error { return fmt.Errorf("boom") })
	s.WaitJobs()
	if st, _ := s.Job(JobRestore, 9); st.State != "failed" || st.Error != "boom" {
		t.Fatalf("%+v", st)
	}
	// Vergeten.
	if !s.CancelJob(JobRestore, 9) || s.CancelJob(JobRestore, 9) {
		t.Fatal("forget")
	}
	if _, ok := s.Job(JobRestore, 9); ok {
		t.Fatal("still known")
	}
}

func TestStartRequestsValidated(t *testing.T) {
	fd := NewFakeDocker()
	fd.Add(engine.ContainerSummary{ID: "dc", Name: "panel-dovecot", State: "running", Labels: map[string]string{"panel.managed": "true", "panel.instance": "main", "panel.role": "mail"}})
	s := New(Config{Hostname: "mail.panel.test", EnvFile: "/nonexistent"}, fd, nil)
	if err := s.StartBackup(1, BackupRequest{}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("empty backup: %v", err)
	}
	if err := s.StartRestore(1, RestoreRequest{Address: "a@klant.test", Key: "mail/x.tar.zst", SHA256: "nope"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad restore: %v", err)
	}
	// Zonder engine geen import.
	if err := s.StartImport(1, ImportRequest{}); !errors.Is(err, ErrNoCompose) {
		t.Fatalf("import without engine: %v", err)
	}
}
