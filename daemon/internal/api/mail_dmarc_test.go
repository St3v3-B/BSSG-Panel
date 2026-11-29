package api

import (
	"encoding/json"
	"strings"
	"testing"

	"panel/daemon/internal/mail"
)

func TestMailDMARCRoutes(t *testing.T) {
	h, fd := mailAPI(t, "mail.panel.test")
	xml := `<feedback><report_metadata><org_name>Reporter</org_name><report_id>api-1</report_id><date_range><begin>1764633600</begin><end>1764720000</end></date_range></report_metadata><policy_published><domain>klant.test</domain><p>none</p></policy_published><record><row><source_ip>192.0.2.4</source_ip><count>3</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row><identifiers><header_from>klant.test</header_from></identifiers></record></feedback>`
	fd.Files["panel-postfix"] = map[string]string{
		mail.DMARCDir + "/1.A.1.eml": "From: a@reporter.test\r\nContent-Type: text/xml\r\n\r\n" + xml,
	}
	if w := do(h, "GET", "/api/mail/dmarc/reports", "", ""); w.Code != 401 {
		t.Fatalf("auth %d", w.Code)
	}
	if w := do(h, "GET", "/api/mail/dmarc/reports?limit=0", "", "tok"); w.Code != 400 {
		t.Fatalf("limit %d", w.Code)
	}
	w := do(h, "GET", "/api/mail/dmarc/reports?limit=5", "", "tok")
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	var b mail.DMARCBatch
	if err := json.Unmarshal(w.Body.Bytes(), &b); err != nil || len(b.Messages) != 1 || b.Messages[0].Reports[0].ReportID != "api-1" || b.Messages[0].Reports[0].Records[0].Count != 3 {
		t.Fatalf("%v %s", err, w.Body)
	}
	if w := do(h, "POST", "/api/mail/dmarc/reports/ack", `{"ids":["../../etc/passwd"]}`, "tok"); w.Code != 400 {
		t.Fatalf("bad id %d", w.Code)
	}
	if w := do(h, "POST", "/api/mail/dmarc/reports/ack", `{"ids":["1.A.1.eml"]}`, "tok"); w.Code != 204 {
		t.Fatalf("ack %d %s", w.Code, w.Body)
	}
	w = do(h, "GET", "/api/mail/dmarc/reports", "", "tok")
	if !strings.Contains(w.Body.String(), `"messages":[]`) {
		t.Fatalf("after ack %s", w.Body)
	}
}
