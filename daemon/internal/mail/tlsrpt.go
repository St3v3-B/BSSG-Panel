package mail

// SMTP-TLS-rapporten (RFC 8460). Zelfde route als de DMARC-rapporten: Postfix levert `tls-reports@<MAIL_HOSTNAME>` af
// via de pipe-dienst `tlsrpt` (master.cf) aan `dmarc-store tlsrpt`, dat elk bericht in TLSRPTDir zet; het panel haalt
// ze op (TLSFetch) en bevestigt ze na het opslaan (TLSAck).
//
// Parsen met de standaardbibliotheek en strikte limieten: MIME-diepte en -aantal delen, gedecodeerde bijlage,
// uitgepakte grootte (gzip, zelf geteld), aantal policies en foutregels. Vrije tekst wordt ingekort en ontdaan van
// stuurtekens.

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/mail"
	"net/netip"
	"sort"
	"strings"
	"time"
)

// Limieten.
const (
	TLSMaxJSON      = 4 << 20
	TLSMaxPolicies  = 100
	TLSMaxFailures  = 1000
	TLSMaxMX        = 20
	TLSMaxReports   = 8
	TLSMaxCount     = 1_000_000_000
	TLSMaxPeriod    = 62 * 24 * time.Hour
	TLSRPTLocalPart = "tls-reports"
)

// TLSRPTDir is de map in panel-postfix waar `dmarc-store tlsrpt` de berichten neerzet.
const TLSRPTDir = "/var/spool/postfix/tls-reports/new"

// TLSFailure is één failure-details-regel.
type TLSFailure struct {
	ResultType          string `json:"result_type"`
	SendingMTAIP        string `json:"sending_mta_ip,omitempty"`
	ReceivingMXHostname string `json:"receiving_mx_hostname,omitempty"`
	ReceivingIP         string `json:"receiving_ip,omitempty"`
	Count               int64  `json:"count"`
	Reason              string `json:"reason,omitempty"`
}

// TLSPolicy is één policy met samenvatting.
type TLSPolicy struct {
	Type     string       `json:"type"`
	Domain   string       `json:"domain"`
	MX       []string     `json:"mx"`
	Success  int64        `json:"success"`
	Failure  int64        `json:"failure"`
	Failures []TLSFailure `json:"failures"`
}

// TLSReport is één rapport.
type TLSReport struct {
	OrgName     string      `json:"org_name"`
	ContactInfo string      `json:"contact_info,omitempty"`
	ReportID    string      `json:"report_id"`
	Begin       time.Time   `json:"begin"`
	End         time.Time   `json:"end"`
	Domain      string      `json:"domain"`
	Policies    []TLSPolicy `json:"policies"`
}

// TLSMessage is één opgehaald bericht.
type TLSMessage struct {
	ID      string      `json:"id"`
	Reports []TLSReport `json:"reports"`
	Error   string      `json:"error,omitempty"`
}

// TLSBatch is het antwoord van TLSFetch.
type TLSBatch struct {
	Messages  []TLSMessage `json:"messages"`
	Remaining int          `json:"remaining"`
}

// TLSFetch leest hoogstens limit berichten uit TLSRPTDir en parst ze (zoals DMARCFetch).
func (s *Service) TLSFetch(ctx context.Context, limit int) (TLSBatch, error) {
	b := TLSBatch{Messages: []TLSMessage{}}
	if s.Hostname() == "" {
		return b, ErrNotConfigured
	}
	if limit <= 0 {
		limit = DMARCDefaultFetchMax
	}
	if limit > DMARCFetchMax {
		limit = DMARCFetchMax
	}
	out, err := s.exec(ctx, s.cfg.Postfix, nil, "ls", "-1", "--", TLSRPTDir)
	if err != nil {
		var ee *ExecError
		if errors.As(err, &ee) {
			return b, nil // map ontbreekt (image van vóór TLS-RPT)
		}
		return b, err
	}
	var names []string
	for _, n := range strings.Split(out, "\n") {
		if n = strings.TrimSpace(n); ValidDMARCFile(n) {
			names = append(names, n)
		}
	}
	sort.Strings(names)
	if len(names) > limit {
		b.Remaining = len(names) - limit
		names = names[:limit]
	}
	for _, n := range names {
		raw, err := s.exec(ctx, s.cfg.Postfix, nil, "cat", "--", TLSRPTDir+"/"+n)
		if err != nil {
			var ee *ExecError
			if errors.As(err, &ee) {
				continue
			}
			return b, err
		}
		m := TLSMessage{ID: n, Reports: []TLSReport{}}
		reps, perr := ParseTLSMessage([]byte(raw))
		if len(reps) > 0 {
			m.Reports = reps
		} else {
			if perr == nil {
				perr = errors.New("no report found")
			}
			m.Error = trim(perr.Error())
			s.log.Warn("tlsrpt: skipping invalid report", "file", n, "err", perr)
		}
		b.Messages = append(b.Messages, m)
	}
	return b, nil
}

// TLSAck verwijdert verwerkte berichten uit TLSRPTDir.
func (s *Service) TLSAck(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	if len(ids) > DMARCAckMax {
		return fmt.Errorf("%w: at most %d ids", ErrInvalid, DMARCAckMax)
	}
	argv := []string{"rm", "-f", "--"}
	for _, id := range ids {
		if !ValidDMARCFile(id) {
			return fmt.Errorf("%w: id %q", ErrInvalid, id)
		}
		argv = append(argv, TLSRPTDir+"/"+id)
	}
	_, err := s.exec(ctx, s.cfg.Postfix, nil, argv...)
	return err
}

// ---------- parsen ----------

type tlsWalker struct {
	parts   int
	reports []TLSReport
	errs    []error
	seen    map[string]bool
}

// ParseTLSMessage parst een ruw mailbericht en geeft de geldige TLS-RPT-rapporten in de bijlagen (of de body).
func ParseTLSMessage(raw []byte) ([]TLSReport, error) {
	if len(raw) > DMARCMaxMessage {
		return nil, fmt.Errorf("message larger than %d bytes", DMARCMaxMessage)
	}
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("mail: %w", err)
	}
	w := &tlsWalker{seen: map[string]bool{}}
	w.part(textprotoHeader(msg.Header), msg.Body, 0)
	if len(w.reports) == 0 && len(w.errs) == 0 {
		return nil, errors.New("no report attachment found")
	}
	return w.reports, errors.Join(w.errs...)
}

func (w *tlsWalker) part(h header, body io.Reader, depth int) {
	w.parts++
	if w.parts > DMARCMaxParts || len(w.reports) >= TLSMaxReports {
		return
	}
	ct, params, err := mime.ParseMediaType(h.Get("Content-Type"))
	if err != nil {
		ct, params = "text/plain", map[string]string{}
	}
	if strings.HasPrefix(ct, "multipart/") {
		if depth >= DMARCMaxDepth {
			w.errs = append(w.errs, errors.New("MIME nesting too deep"))
			return
		}
		if params["boundary"] == "" {
			w.errs = append(w.errs, errors.New("multipart without boundary"))
			return
		}
		mr := multipart.NewReader(body, params["boundary"])
		for {
			p, err := mr.NextRawPart()
			if err == io.EOF {
				return
			}
			if err != nil {
				w.errs = append(w.errs, fmt.Errorf("multipart: %w", err))
				return
			}
			w.part(p.Header, p, depth+1)
			if w.parts > DMARCMaxParts {
				return
			}
		}
	}
	name := strings.ToLower(filename(h))
	isCandidate := strings.HasPrefix(ct, "application/tlsrpt") || strings.HasSuffix(name, ".json") || strings.HasSuffix(name, ".json.gz") || strings.HasSuffix(name, ".gz") ||
		ct == "application/gzip" || ct == "application/x-gzip" || ct == "application/json" || ct == "application/octet-stream"
	if !isCandidate {
		return
	}
	data, err := decodeTransfer(h.Get("Content-Transfer-Encoding"), body)
	if err != nil {
		w.errs = append(w.errs, err)
		return
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return
	}
	r, err := ParseTLSAttachment(data)
	if err != nil {
		w.errs = append(w.errs, fmt.Errorf("%s: %w", firstNonEmpty(name, ct), err))
		return
	}
	k := r.OrgName + "\x00" + r.ReportID
	if !w.seen[k] {
		w.seen[k] = true
		w.reports = append(w.reports, r)
	}
}

// ParseTLSAttachment herkent gzip aan de eerste bytes, pakt uit (max. TLSMaxJSON) en parst de JSON.
func ParseTLSAttachment(data []byte) (TLSReport, error) {
	if bytes.HasPrefix(data, []byte{0x1f, 0x8b}) {
		zr, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return TLSReport{}, fmt.Errorf("gzip: %w", err)
		}
		x, err := readLimited(zr, TLSMaxJSON)
		if err != nil {
			return TLSReport{}, fmt.Errorf("gzip: %w", err)
		}
		data = x
	}
	if len(data) > TLSMaxJSON {
		return TLSReport{}, fmt.Errorf("report larger than %d bytes", TLSMaxJSON)
	}
	return ParseTLSJSON(data)
}

type tlsJSON struct {
	Org       string `json:"organization-name"`
	DateRange struct {
		Start string `json:"start-datetime"`
		End   string `json:"end-datetime"`
	} `json:"date-range"`
	Contact  string `json:"contact-info"`
	ReportID string `json:"report-id"`
	Policies []struct {
		Policy struct {
			Type   string   `json:"policy-type"`
			Domain string   `json:"policy-domain"`
			MX     []string `json:"mx-host"`
		} `json:"policy"`
		Summary struct {
			Success int64 `json:"total-successful-session-count"`
			Failure int64 `json:"total-failure-session-count"`
		} `json:"summary"`
		Failures []struct {
			ResultType  string `json:"result-type"`
			SendingIP   string `json:"sending-mta-ip"`
			MXHost      string `json:"receiving-mx-hostname"`
			ReceivingIP string `json:"receiving-ip"`
			Count       int64  `json:"failed-session-count"`
			Info        string `json:"additional-information"`
			Code        string `json:"failure-reason-code"`
		} `json:"failure-details"`
	} `json:"policies"`
}

func validIP(s string) string {
	a, err := netip.ParseAddr(strings.TrimSpace(s))
	if err != nil {
		return ""
	}
	return a.Unmap().String()
}

// ParseTLSJSON parst één RFC 8460-rapport en controleert het.
func ParseTLSJSON(data []byte) (TLSReport, error) {
	var j tlsJSON
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(&j); err != nil {
		return TLSReport{}, fmt.Errorf("json: %w", err)
	}
	r := TLSReport{OrgName: text(j.Org, 200), ContactInfo: text(j.Contact, 200), ReportID: text(j.ReportID, 200), Policies: []TLSPolicy{}}
	if r.OrgName == "" || r.ReportID == "" {
		return TLSReport{}, errors.New("organization-name and report-id are required")
	}
	var err error
	if r.Begin, err = time.Parse(time.RFC3339, strings.TrimSpace(j.DateRange.Start)); err != nil {
		return TLSReport{}, fmt.Errorf("invalid start-datetime %q", text(j.DateRange.Start, 40))
	}
	if r.End, err = time.Parse(time.RFC3339, strings.TrimSpace(j.DateRange.End)); err != nil {
		return TLSReport{}, fmt.Errorf("invalid end-datetime %q", text(j.DateRange.End, 40))
	}
	r.Begin, r.End = r.Begin.UTC(), r.End.UTC()
	if !r.End.After(r.Begin) || r.End.Sub(r.Begin) > TLSMaxPeriod {
		return TLSReport{}, errors.New("invalid date-range")
	}
	if len(j.Policies) == 0 || len(j.Policies) > TLSMaxPolicies {
		return TLSReport{}, fmt.Errorf("%d policies (1..%d)", len(j.Policies), TLSMaxPolicies)
	}
	nf := 0
	count := func(n int64) (int64, error) {
		if n < 0 || n > TLSMaxCount {
			return 0, fmt.Errorf("invalid session count %d", n)
		}
		return n, nil
	}
	for _, p := range j.Policies {
		tp := TLSPolicy{Type: word(strings.ReplaceAll(p.Policy.Type, "-", "_")), Domain: domainText(p.Policy.Domain), MX: []string{}, Failures: []TLSFailure{}}
		tp.Type = strings.ReplaceAll(tp.Type, "_", "-")
		if tp.Type == "" {
			tp.Type = "unknown"
		}
		if !ValidDomain(tp.Domain) {
			return TLSReport{}, fmt.Errorf("invalid policy-domain %q", text(p.Policy.Domain, 60))
		}
		for _, mx := range p.Policy.MX {
			if len(tp.MX) >= TLSMaxMX {
				break
			}
			if v := domainText(mx); v != "" {
				tp.MX = append(tp.MX, v)
			}
		}
		if tp.Success, err = count(p.Summary.Success); err != nil {
			return TLSReport{}, err
		}
		if tp.Failure, err = count(p.Summary.Failure); err != nil {
			return TLSReport{}, err
		}
		for _, f := range p.Failures {
			if nf >= TLSMaxFailures {
				break
			}
			nf++
			c, err := count(f.Count)
			if err != nil {
				return TLSReport{}, err
			}
			rt := strings.ToLower(strings.TrimSpace(f.ResultType))
			if len(rt) > 64 || strings.ContainsFunc(rt, func(r rune) bool { return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') }) || rt == "" {
				rt = "unknown"
			}
			tp.Failures = append(tp.Failures, TLSFailure{
				ResultType: rt, SendingMTAIP: validIP(f.SendingIP), ReceivingIP: validIP(f.ReceivingIP),
				ReceivingMXHostname: domainText(f.MXHost), Count: c, Reason: text(firstNonEmpty(f.Code, f.Info), 300),
			})
		}
		r.Policies = append(r.Policies, tp)
	}
	r.Domain = r.Policies[0].Domain
	return r, nil
}
