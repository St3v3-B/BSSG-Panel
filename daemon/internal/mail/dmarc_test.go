package mail

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"

	"panel/daemon/internal/engine"
)

// Nagemaakte rapporten: alleen .test-domeinen en documentatie-IP's.

func dmarcXML(org, id, domain string, records ...string) string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <version>1.0</version>
  <report_metadata>
    <org_name>` + org + `</org_name>
    <email>noreply-dmarc@reporter.test</email>
    <report_id>` + id + `</report_id>
    <date_range><begin>1764633600</begin><end>1764720000</end></date_range>
  </report_metadata>
  <policy_published>
    <domain>` + domain + `</domain><adkim>r</adkim><aspf>r</aspf><p>none</p><sp>none</sp><pct>100</pct>
  </policy_published>
  ` + strings.Join(records, "\n") + `
</feedback>`
}

func dmarcRec(ip string, count int, dkim, spf string) string {
	return fmt.Sprintf(`<record>
    <row><source_ip>%s</source_ip><count>%d</count>
      <policy_evaluated><disposition>none</disposition><dkim>%s</dkim><spf>%s</spf></policy_evaluated></row>
    <identifiers><header_from>klant.test</header_from><envelope_from>klant.test</envelope_from></identifiers>
    <auth_results>
      <dkim><domain>other.test</domain><selector>s1</selector><result>fail</result></dkim>
      <dkim><domain>klant.test</domain><selector>dkim</selector><result>%s</result></dkim>
      <spf><domain>klant.test</domain><scope>mfrom</scope><result>%s</result></spf>
    </auth_results>
  </record>`, ip, count, dkim, spf, dkim, spf)
}

func gz(t *testing.T, s string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	_, _ = w.Write([]byte(s))
	_ = w.Close()
	return b.Bytes()
}

func zipOf(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for n, c := range files {
		f, err := w.Create(n)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = f.Write([]byte(c))
	}
	_ = w.Close()
	return b.Bytes()
}

func b64lines(b []byte) string {
	s := base64.StdEncoding.EncodeToString(b)
	var out strings.Builder
	for len(s) > 76 {
		out.WriteString(s[:76] + "\r\n")
		s = s[76:]
	}
	out.WriteString(s)
	return out.String()
}

func mimeMsg(ct, name string, data []byte) string {
	return "From: noreply-dmarc@reporter.test\r\nTo: dmarc-reports@mail.panel.test\r\nSubject: Report Domain: klant.test\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"BND\"\r\n\r\n" +
		"--BND\r\nContent-Type: text/plain\r\n\r\nThis is a DMARC aggregate report.\r\n" +
		"--BND\r\nContent-Type: " + ct + "; name=\"" + name + "\"\r\nContent-Transfer-Encoding: base64\r\n" +
		"Content-Disposition: attachment; filename=\"" + name + "\"\r\n\r\n" + b64lines(data) + "\r\n--BND--\r\n"
}

func TestParseDMARCXML(t *testing.T) {
	x := dmarcXML("Reporter Test", "r-1", "Klant.TEST.", dmarcRec("192.0.2.10", 12, "pass", "fail"), dmarcRec("::ffff:198.51.100.7", 3, "fail", "fail"))
	r, err := ParseDMARCXML([]byte(x))
	if err != nil {
		t.Fatal(err)
	}
	if r.OrgName != "Reporter Test" || r.ReportID != "r-1" || r.Domain != "klant.test" || r.P != "none" || r.Pct == nil || *r.Pct != 100 {
		t.Fatalf("%+v", r)
	}
	if r.Begin.Unix() != 1764633600 || r.End.Unix() != 1764720000 {
		t.Fatalf("range %v %v", r.Begin, r.End)
	}
	if len(r.Records) != 2 {
		t.Fatalf("records %d", len(r.Records))
	}
	a, b := r.Records[0], r.Records[1]
	if a.SourceIP != "192.0.2.10" || a.Count != 12 || !a.DKIMAligned || a.SPFAligned || a.DKIMDomain != "klant.test" || a.DKIMResult != "pass" || a.SPFResult != "fail" {
		t.Fatalf("a %+v", a)
	}
	if b.SourceIP != "198.51.100.7" || b.DKIMAligned || b.DKIMDomain != "other.test" {
		t.Fatalf("b %+v", b)
	}
}

func TestParseDMARCXMLRejects(t *testing.T) {
	ok := dmarcRec("192.0.2.1", 1, "pass", "pass")
	cases := map[string]string{
		"doctype": `<?xml version="1.0"?><!DOCTYPE feedback [<!ENTITY x SYSTEM "file:///etc/passwd">]><feedback><report_metadata><org_name>&x;</org_name></report_metadata></feedback>`,
		"billion": `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]><feedback>&lol2;</feedback>`,
		"entity":  `<feedback><report_metadata><org_name>&ext;</org_name></report_metadata></feedback>`,
		"broken":  `<feedback><report_metadata><org_name>x</org_name>`,
		"no id":   dmarcXML("Reporter", "", "klant.test", ok),
		"domain":  dmarcXML("Reporter", "1", "not a domain", ok),
		"ip":      dmarcXML("Reporter", "1", "klant.test", dmarcRec("999.1.1.1", 1, "pass", "pass")),
		"count":   dmarcXML("Reporter", "1", "klant.test", dmarcRec("192.0.2.1", -5, "pass", "pass")),
		"range":   strings.Replace(dmarcXML("Reporter", "1", "klant.test", ok), "<end>1764720000</end>", "<end>1</end>", 1),
		"charset": strings.Replace(dmarcXML("Reporter", "1", "klant.test", ok), "UTF-8", "EBCDIC", 1),
	}
	for name, x := range cases {
		if _, err := ParseDMARCXML([]byte(x)); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	// Te veel records.
	recs := strings.Repeat("<record></record>", DMARCMaxRecords+1)
	if _, err := ParseDMARCXML([]byte(dmarcXML("Reporter", "1", "klant.test", recs))); err == nil || !strings.Contains(err.Error(), "records") {
		t.Errorf("records: %v", err)
	}
}

func TestParseDMARCTextSanitized(t *testing.T) {
	x := dmarcXML("Evil\x7f&lt;b&gt;\tOrg", "id", "klant.test", dmarcRec("192.0.2.1", 1, "PASS", "weird value!"))
	r, err := ParseDMARCXML([]byte(x))
	if err != nil {
		t.Fatal(err)
	}
	if strings.ContainsAny(r.OrgName, "\x7f\t") {
		t.Fatalf("%q", r.OrgName)
	}
	if !r.Records[0].DKIMAligned || r.Records[0].SPFAligned || r.Records[0].SPFResult != "" {
		t.Fatalf("%+v", r.Records[0])
	}
}

func TestParseDMARCMessageFormats(t *testing.T) {
	x := dmarcXML("Reporter Test", "fmt-1", "klant.test", dmarcRec("203.0.113.5", 4, "pass", "pass"))
	for name, raw := range map[string]string{
		"xml":  mimeMsg("text/xml", "reporter.test!klant.test!1!2.xml", []byte(x)),
		"gz":   mimeMsg("application/gzip", "reporter.test!klant.test!1!2.xml.gz", gz(t, x)),
		"zip":  mimeMsg("application/zip", "reporter.test!klant.test!1!2.zip", zipOf(t, map[string]string{"report.xml": x, "readme.txt": "hi"})),
		"bare": "From: a@reporter.test\r\nContent-Type: application/gzip\r\nContent-Transfer-Encoding: base64\r\n\r\n" + b64lines(gz(t, x)) + "\r\n",
	} {
		reps, err := ParseDMARCMessage([]byte(raw))
		if err != nil || len(reps) != 1 || reps[0].ReportID != "fmt-1" || reps[0].Records[0].Count != 4 {
			t.Errorf("%s: %v %+v", name, err, reps)
		}
	}
}

func TestParseDMARCMessageMalicious(t *testing.T) {
	x := dmarcXML("Reporter", "1", "klant.test", dmarcRec("192.0.2.1", 1, "pass", "pass"))
	// gzip-bom: 30 MiB nullen pakt uit tot meer dan DMARCMaxXML.
	bomb := gz(t, strings.Repeat("\x00", DMARCMaxXML+1024))
	if _, err := ParseDMARCMessage([]byte(mimeMsg("application/gzip", "a.xml.gz", bomb))); err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Errorf("gzip bomb: %v", err)
	}
	// zip-bom.
	zb := zipOf(t, map[string]string{"a.xml": strings.Repeat(" ", DMARCMaxXML+1024)})
	if _, err := ParseDMARCMessage([]byte(mimeMsg("application/zip", "a.zip", zb))); err == nil {
		t.Errorf("zip bomb: no error")
	}
	// Te veel entries.
	many := map[string]string{}
	for i := 0; i <= DMARCMaxZipEntries; i++ {
		many[fmt.Sprintf("r%d.xml", i)] = x
	}
	if _, err := ParseDMARCMessage([]byte(mimeMsg("application/zip", "a.zip", zipOf(t, many)))); err == nil || !strings.Contains(err.Error(), "entries") {
		t.Errorf("entries: %v", err)
	}
	// Kapotte zip en gzip.
	for _, d := range [][]byte{[]byte("PK\x03\x04garbage"), {0x1f, 0x8b, 1, 2, 3}} {
		if _, err := ParseDMARCMessage([]byte(mimeMsg("application/octet-stream", "a.bin", d))); err == nil {
			t.Errorf("broken archive: no error")
		}
	}
	// XXE in een zip.
	xxe := `<?xml version="1.0"?><!DOCTYPE f [<!ENTITY x SYSTEM "file:///etc/passwd">]><feedback>&x;</feedback>`
	if _, err := ParseDMARCMessage([]byte(mimeMsg("application/zip", "a.zip", zipOf(t, map[string]string{"a.xml": xxe})))); err == nil || !strings.Contains(err.Error(), "DOCTYPE") {
		t.Errorf("xxe: %v", err)
	}
	// Te diep geneste multiparts.
	msg := "Content-Type: text/plain\r\n\r\nx\r\n"
	for i := 0; i < DMARCMaxDepth+2; i++ {
		b := fmt.Sprintf("b%d", i)
		msg = "Content-Type: multipart/mixed; boundary=" + b + "\r\n\r\n--" + b + "\r\n" + msg + "--" + b + "--\r\n"
	}
	if _, err := ParseDMARCMessage([]byte("From: a@reporter.test\r\n" + msg)); err == nil || !strings.Contains(err.Error(), "deep") {
		t.Errorf("depth: %v", err)
	}
	// Geen bijlage.
	if _, err := ParseDMARCMessage([]byte("From: a@reporter.test\r\nContent-Type: text/plain\r\n\r\nhello\r\n")); err == nil {
		t.Errorf("no attachment: no error")
	}
	// Te groot bericht.
	if _, err := ParseDMARCMessage(make([]byte, DMARCMaxMessage+1)); err == nil {
		t.Errorf("size: no error")
	}
	// Geen mail.
	if _, err := ParseDMARCMessage([]byte("\x00\x01\x02")); err == nil {
		t.Errorf("garbage: no error")
	}
}

func TestParseDMARCMessageDedupAndPartial(t *testing.T) {
	x := dmarcXML("Reporter", "dup", "klant.test", dmarcRec("192.0.2.1", 1, "pass", "pass"))
	raw := "From: a@reporter.test\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=B\r\n\r\n" +
		"--B\r\nContent-Type: text/xml; name=a.xml\r\n\r\n" + x + "\r\n" +
		"--B\r\nContent-Type: application/gzip; name=a.xml.gz\r\nContent-Transfer-Encoding: base64\r\n\r\n" + b64lines(gz(t, x)) + "\r\n" +
		"--B\r\nContent-Type: application/zip; name=bad.zip\r\nContent-Transfer-Encoding: base64\r\n\r\n" + b64lines([]byte("PK\x03\x04nope")) + "\r\n--B--\r\n"
	reps, err := ParseDMARCMessage([]byte(raw))
	if len(reps) != 1 {
		t.Fatalf("dedup: %d", len(reps))
	}
	if err == nil {
		t.Fatal("expected informational error for bad.zip")
	}
}

func dmarcService(t *testing.T) (*Service, *FakeDocker) {
	t.Helper()
	fd := NewFakeDocker()
	labels := map[string]string{"panel.managed": "true", "panel.instance": "main", "panel.role": "mail"}
	fd.Add(engine.ContainerSummary{ID: "pf", Name: "panel-postfix", Labels: labels, State: "running"})
	s := New(Config{Hostname: "mail.panel.test", EnvFile: filepath.Join(t.TempDir(), "none.env")}, fd, slog.New(slog.NewTextHandler(io.Discard, nil)))
	return s, fd
}

func TestDMARCFetchAndAck(t *testing.T) {
	s, fd := dmarcService(t)
	ctx := context.Background()
	// Map ontbreekt: leeg (de fake geeft een lege ls; laat ls falen).
	fd.Handler = func(c string, argv []string, _ string) (string, string, int, bool) {
		if argv[0] == "ls" {
			return "", "ls: cannot access", 2, true
		}
		return "", "", 0, false
	}
	b, err := s.DMARCFetch(ctx, 0)
	if err != nil || len(b.Messages) != 0 {
		t.Fatalf("missing dir: %v %+v", err, b)
	}
	fd.Handler = nil
	x := dmarcXML("Reporter", "f-1", "klant.test", dmarcRec("192.0.2.1", 2, "pass", "fail"))
	fd.Files["panel-postfix"] = map[string]string{
		DMARCDir + "/1764700000.AB12.1.eml": mimeMsg("application/gzip", "a.xml.gz", gz(t, x)),
		DMARCDir + "/1764700001.CD34.2.eml": "From: a@reporter.test\r\nContent-Type: text/plain\r\n\r\nspam\r\n",
		DMARCDir + "/1764700002.EF56.3.eml": mimeMsg("text/xml", "b.xml", []byte(x)),
		DMARCDir + "/-rf.eml":               "x",
		DMARCDir + "/notes.txt":             "x",
	}
	b, err = s.DMARCFetch(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(b.Messages) != 2 || b.Remaining != 1 {
		t.Fatalf("%+v", b)
	}
	if b.Messages[0].ID != "1764700000.AB12.1.eml" || len(b.Messages[0].Reports) != 1 || b.Messages[0].Error != "" {
		t.Fatalf("m0 %+v", b.Messages[0])
	}
	if len(b.Messages[1].Reports) != 0 || b.Messages[1].Error == "" {
		t.Fatalf("m1 %+v", b.Messages[1])
	}
	if err := s.DMARCAck(ctx, []string{b.Messages[0].ID, b.Messages[1].ID}); err != nil {
		t.Fatal(err)
	}
	b, _ = s.DMARCFetch(ctx, 50)
	if len(b.Messages) != 1 || b.Messages[0].ID != "1764700002.EF56.3.eml" || b.Remaining != 0 {
		t.Fatalf("after ack %+v", b)
	}
	for _, bad := range [][]string{{"../x.eml"}, {"-rf.eml"}, {"/etc/passwd"}, {"a b.eml"}} {
		if err := s.DMARCAck(ctx, bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("%v: %v", bad, err)
		}
	}
	many := make([]string, DMARCAckMax+1)
	for i := range many {
		many[i] = fmt.Sprintf("%d.eml", i)
	}
	if err := s.DMARCAck(ctx, many); !errors.Is(err, ErrInvalid) {
		t.Errorf("too many: %v", err)
	}
	// Niet geconfigureerd.
	s2 := New(Config{EnvFile: filepath.Join(t.TempDir(), "none.env")}, fd, nil)
	if _, err := s2.DMARCFetch(ctx, 1); !errors.Is(err, ErrNotConfigured) {
		t.Errorf("not configured: %v", err)
	}
}
