package mail

// DMARC-aggregaterapporten (RFC 7489 §7.2, appendix C).
//
// Ontvangen: Postfix levert `dmarc-reports@<MAIL_HOSTNAME>` af via de pipe-dienst `dmarc` (master.cf) aan
// /usr/local/bin/dmarc-store, dat elk bericht als los bestand in DMARCDir (in het spoolvolume van panel-postfix)
// zet. Het panel haalt ze periodiek op via de daemon: DMARCFetch leest (docker exec ls/cat) en parst, DMARCAck
// verwijdert ze pas nadat het panel ze heeft opgeslagen.
//
// Parsen gebeurt hier, met de standaardbibliotheek en strikte limieten: MIME-diepte en -aantal delen, grootte
// van een bijlage, uitgepakte grootte (gzip en zip, ongeacht wat de zip-header belooft), aantal zip-entries en
// records. encoding/xml kent geen externe entities; een document met een DOCTYPE/ENTITY-declaratie weigeren we
// daarnaast helemaal.

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"net/netip"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Limieten van de parser.
const (
	DMARCMaxMessage      = 8 << 20  // ruw bericht (de store-script kapt al op 6 MiB af)
	DMARCMaxAttachment   = 8 << 20  // gedecodeerde bijlage
	DMARCMaxXML          = 20 << 20 // uitgepakt XML-document
	DMARCMaxZipEntries   = 16
	DMARCMaxRecords      = 20000
	DMARCMaxReports      = 8 // rapporten per bericht
	DMARCMaxParts        = 64
	DMARCMaxDepth        = 5
	DMARCMaxCount        = 100_000_000 // berichten per record
	DMARCMaxPeriod       = 62 * 24 * time.Hour
	DMARCFetchMax        = 50
	DMARCAckMax          = 200
	DMARCDefaultFetchMax = 20
)

// DMARCDir is de map in panel-postfix waar dmarc-store de berichten neerzet (zie deploy/mail/postfix).
const DMARCDir = "/var/spool/postfix/dmarc-reports/new"

// DMARCLocalPart is het local part van het rapportadres (dmarc-reports@<MAIL_HOSTNAME>).
const DMARCLocalPart = "dmarc-reports"

var reDMARCFile = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z._-]{0,127}\.eml$`)

// ValidDMARCFile: bestandsnaam zoals dmarc-store hem maakt (geen pad, geen opties).
func ValidDMARCFile(n string) bool { return reDMARCFile.MatchString(n) && !strings.Contains(n, "..") }

// DMARCRecord is één <record> van een rapport.
type DMARCRecord struct {
	SourceIP     string   `json:"source_ip"`
	Count        int64    `json:"count"`
	Disposition  string   `json:"disposition"`
	DKIMAligned  bool     `json:"dkim_aligned"`
	SPFAligned   bool     `json:"spf_aligned"`
	HeaderFrom   string   `json:"header_from"`
	EnvelopeFrom string   `json:"envelope_from,omitempty"`
	EnvelopeTo   string   `json:"envelope_to,omitempty"`
	DKIMDomain   string   `json:"dkim_domain,omitempty"`
	DKIMSelector string   `json:"dkim_selector,omitempty"`
	DKIMResult   string   `json:"dkim_result,omitempty"`
	SPFDomain    string   `json:"spf_domain,omitempty"`
	SPFResult    string   `json:"spf_result,omitempty"`
	Reasons      []string `json:"reasons"`
}

// DMARCReport is één aggregaterapport.
type DMARCReport struct {
	OrgName  string        `json:"org_name"`
	OrgEmail string        `json:"org_email,omitempty"`
	ReportID string        `json:"report_id"`
	Begin    time.Time     `json:"begin"`
	End      time.Time     `json:"end"`
	Domain   string        `json:"domain"`
	ADKIM    string        `json:"adkim,omitempty"`
	ASPF     string        `json:"aspf,omitempty"`
	P        string        `json:"p"`
	SP       string        `json:"sp,omitempty"`
	Pct      *int          `json:"pct,omitempty"`
	Errors   []string      `json:"errors"`
	Records  []DMARCRecord `json:"records"`
}

// DMARCMessage is één opgehaald bericht: rapporten, of een fout als er geen geldig rapport in zat.
type DMARCMessage struct {
	ID      string        `json:"id"`
	Reports []DMARCReport `json:"reports"`
	Error   string        `json:"error,omitempty"`
}

// DMARCBatch is het antwoord van DMARCFetch.
type DMARCBatch struct {
	Messages  []DMARCMessage `json:"messages"`
	Remaining int            `json:"remaining"`
}

// ---------- ophalen ----------

// DMARCFetch leest hoogstens limit berichten uit DMARCDir en parst ze. Ongeldige berichten komen terug met Error
// (en een logregel); het panel bevestigt ze allemaal met DMARCAck. Bestaat de map nog niet (image van vóór deze
// versie), dan is het resultaat leeg.
func (s *Service) DMARCFetch(ctx context.Context, limit int) (DMARCBatch, error) {
	b := DMARCBatch{Messages: []DMARCMessage{}}
	if s.Hostname() == "" {
		return b, ErrNotConfigured
	}
	if limit <= 0 {
		limit = DMARCDefaultFetchMax
	}
	if limit > DMARCFetchMax {
		limit = DMARCFetchMax
	}
	out, err := s.exec(ctx, s.cfg.Postfix, nil, "ls", "-1", "--", DMARCDir)
	if err != nil {
		var ee *ExecError
		if errors.As(err, &ee) {
			return b, nil // map ontbreekt
		}
		return b, err
	}
	var names []string
	for _, n := range strings.Split(out, "\n") {
		n = strings.TrimSpace(n)
		if ValidDMARCFile(n) {
			names = append(names, n)
		}
	}
	sort.Strings(names)
	if len(names) > limit {
		b.Remaining = len(names) - limit
		names = names[:limit]
	}
	for _, n := range names {
		raw, err := s.exec(ctx, s.cfg.Postfix, nil, "cat", "--", DMARCDir+"/"+n)
		if err != nil {
			var ee *ExecError
			if errors.As(err, &ee) {
				continue // tussendoor verdwenen
			}
			return b, err
		}
		m := DMARCMessage{ID: n, Reports: []DMARCReport{}}
		reps, perr := ParseDMARCMessage([]byte(raw))
		if len(reps) > 0 {
			m.Reports = reps
		} else {
			if perr == nil {
				perr = errors.New("no report found")
			}
			m.Error = trim(perr.Error())
			s.log.Warn("dmarc: skipping invalid report", "file", n, "err", perr)
		}
		b.Messages = append(b.Messages, m)
	}
	return b, nil
}

// DMARCAck verwijdert verwerkte berichten uit DMARCDir.
func (s *Service) DMARCAck(ctx context.Context, ids []string) error {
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
		argv = append(argv, DMARCDir+"/"+id)
	}
	_, err := s.exec(ctx, s.cfg.Postfix, nil, argv...)
	return err
}

// ---------- MIME ----------

type dmarcWalker struct {
	parts   int
	reports []DMARCReport
	errs    []error
	seen    map[string]bool
}

// ParseDMARCMessage parst een ruw mailbericht en geeft alle geldige rapporten in de bijlagen (of de body).
// De fout is gezet als er iets ongeldig was; met rapporten erbij is dat alleen informatief.
func ParseDMARCMessage(raw []byte) ([]DMARCReport, error) {
	if len(raw) > DMARCMaxMessage {
		return nil, fmt.Errorf("message larger than %d bytes", DMARCMaxMessage)
	}
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("mail: %w", err)
	}
	w := &dmarcWalker{seen: map[string]bool{}}
	w.part(textprotoHeader(msg.Header), msg.Body, 0)
	if len(w.reports) == 0 && len(w.errs) == 0 {
		return nil, errors.New("no report attachment found")
	}
	return w.reports, errors.Join(w.errs...)
}

type header interface{ Get(string) string }

type textprotoHeader mail.Header

func (h textprotoHeader) Get(k string) string { return mail.Header(h).Get(k) }

func (w *dmarcWalker) part(h header, body io.Reader, depth int) {
	w.parts++
	if w.parts > DMARCMaxParts {
		if w.parts == DMARCMaxParts+1 {
			w.errs = append(w.errs, errors.New("too many MIME parts"))
		}
		return
	}
	if len(w.reports) >= DMARCMaxReports {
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
		bnd := params["boundary"]
		if bnd == "" {
			w.errs = append(w.errs, errors.New("multipart without boundary"))
			return
		}
		mr := multipart.NewReader(body, bnd)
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
	name := filename(h)
	if !candidate(ct, name) {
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
	reps, err := ParseDMARCAttachment(data)
	if err != nil {
		w.errs = append(w.errs, fmt.Errorf("%s: %w", firstNonEmpty(name, ct), err))
		return
	}
	for _, r := range reps {
		k := r.OrgName + "\x00" + r.ReportID
		if w.seen[k] || len(w.reports) >= DMARCMaxReports {
			continue
		}
		w.seen[k] = true
		w.reports = append(w.reports, r)
	}
}

func firstNonEmpty(a ...string) string {
	for _, x := range a {
		if x != "" {
			return x
		}
	}
	return ""
}

func filename(h header) string {
	if _, p, err := mime.ParseMediaType(h.Get("Content-Disposition")); err == nil && p["filename"] != "" {
		return p["filename"]
	}
	if _, p, err := mime.ParseMediaType(h.Get("Content-Type")); err == nil {
		return p["name"]
	}
	return ""
}

// candidate: kan dit deel een rapport zijn (type of naam .xml/.gz/.zip)?
func candidate(ct, name string) bool {
	n := strings.ToLower(name)
	if strings.HasSuffix(n, ".xml") || strings.HasSuffix(n, ".gz") || strings.HasSuffix(n, ".zip") || strings.HasSuffix(n, ".xml.gz") {
		return true
	}
	switch ct {
	case "application/zip", "application/x-zip-compressed", "application/x-zip", "application/gzip", "application/x-gzip",
		"application/xml", "text/xml", "application/octet-stream":
		return true
	}
	return false
}

func decodeTransfer(cte string, body io.Reader) ([]byte, error) {
	var r io.Reader
	switch strings.ToLower(strings.TrimSpace(cte)) {
	case "base64":
		r = base64.NewDecoder(base64.StdEncoding, &stripSpace{r: body})
	case "quoted-printable":
		r = quotedprintable.NewReader(body)
	default:
		r = body
	}
	data, err := io.ReadAll(io.LimitReader(r, DMARCMaxAttachment+1))
	if err != nil {
		return nil, fmt.Errorf("decode %s: %w", cte, err)
	}
	if len(data) > DMARCMaxAttachment {
		return nil, fmt.Errorf("attachment larger than %d bytes", DMARCMaxAttachment)
	}
	return data, nil
}

// stripSpace laat witruimte (regeleinden in base64) weg.
type stripSpace struct{ r io.Reader }

func (s *stripSpace) Read(p []byte) (int, error) {
	for {
		n, err := s.r.Read(p)
		j := 0
		for _, c := range p[:n] {
			if c != '\r' && c != '\n' && c != ' ' && c != '\t' {
				p[j] = c
				j++
			}
		}
		if j > 0 || err != nil {
			return j, err
		}
	}
}

// ---------- archieven ----------

// ParseDMARCAttachment herkent zip, gzip of XML aan de eerste bytes en geeft de rapporten.
func ParseDMARCAttachment(data []byte) ([]DMARCReport, error) {
	switch {
	case bytes.HasPrefix(data, []byte("PK\x03\x04")):
		return parseZip(data)
	case bytes.HasPrefix(data, []byte{0x1f, 0x8b}):
		zr, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, fmt.Errorf("gzip: %w", err)
		}
		x, err := readLimited(zr, DMARCMaxXML)
		if err != nil {
			return nil, fmt.Errorf("gzip: %w", err)
		}
		r, err := ParseDMARCXML(x)
		if err != nil {
			return nil, err
		}
		return []DMARCReport{r}, nil
	default:
		r, err := ParseDMARCXML(data)
		if err != nil {
			return nil, err
		}
		return []DMARCReport{r}, nil
	}
}

func readLimited(r io.Reader, max int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > max {
		return nil, fmt.Errorf("uncompressed size exceeds %d bytes", max)
	}
	return b, nil
}

func parseZip(data []byte) ([]DMARCReport, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, fmt.Errorf("zip: %w", err)
	}
	if len(zr.File) > DMARCMaxZipEntries {
		return nil, fmt.Errorf("zip: %d entries (max %d)", len(zr.File), DMARCMaxZipEntries)
	}
	var out []DMARCReport
	var errs []error
	budget := int64(DMARCMaxXML)
	for _, f := range zr.File {
		if f.FileInfo().IsDir() || !strings.HasSuffix(strings.ToLower(path.Base(f.Name)), ".xml") {
			continue
		}
		if f.UncompressedSize64 > uint64(budget) {
			return nil, fmt.Errorf("zip: %s too large", f.Name)
		}
		rc, err := f.Open()
		if err != nil {
			errs = append(errs, fmt.Errorf("zip %s: %w", f.Name, err))
			continue
		}
		// Niet op de header vertrouwen: zelf begrenzen.
		x, err := readLimited(rc, budget)
		_ = rc.Close()
		if err != nil {
			return nil, fmt.Errorf("zip %s: %w", f.Name, err)
		}
		budget -= int64(len(x))
		r, err := ParseDMARCXML(x)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		out = append(out, r)
		if len(out) >= DMARCMaxReports {
			break
		}
	}
	if len(out) == 0 {
		if len(errs) == 0 {
			return nil, errors.New("zip: no .xml entry")
		}
		return nil, errors.Join(errs...)
	}
	return out, nil
}

// ---------- XML ----------

type xmlFeedback struct {
	XMLName  xml.Name `xml:"feedback"`
	Metadata struct {
		OrgName   string `xml:"org_name"`
		Email     string `xml:"email"`
		ReportID  string `xml:"report_id"`
		DateRange struct {
			Begin string `xml:"begin"`
			End   string `xml:"end"`
		} `xml:"date_range"`
		Errors []string `xml:"error"`
	} `xml:"report_metadata"`
	Policy struct {
		Domain string `xml:"domain"`
		ADKIM  string `xml:"adkim"`
		ASPF   string `xml:"aspf"`
		P      string `xml:"p"`
		SP     string `xml:"sp"`
		Pct    string `xml:"pct"`
	} `xml:"policy_published"`
	Records []struct {
		Row struct {
			SourceIP string `xml:"source_ip"`
			Count    string `xml:"count"`
			Policy   struct {
				Disposition string `xml:"disposition"`
				DKIM        string `xml:"dkim"`
				SPF         string `xml:"spf"`
				Reasons     []struct {
					Type    string `xml:"type"`
					Comment string `xml:"comment"`
				} `xml:"reason"`
			} `xml:"policy_evaluated"`
		} `xml:"row"`
		Identifiers struct {
			EnvelopeTo   string `xml:"envelope_to"`
			EnvelopeFrom string `xml:"envelope_from"`
			HeaderFrom   string `xml:"header_from"`
		} `xml:"identifiers"`
		Auth struct {
			DKIM []struct {
				Domain   string `xml:"domain"`
				Selector string `xml:"selector"`
				Result   string `xml:"result"`
			} `xml:"dkim"`
			SPF []struct {
				Domain string `xml:"domain"`
				Result string `xml:"result"`
			} `xml:"spf"`
		} `xml:"auth_results"`
	} `xml:"record"`
}

var reWord = regexp.MustCompile(`^[a-z_]{1,24}$`)

// word: enum-achtige waarde (pass, fail, none, …) in kleine letters, anders "".
func word(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if reWord.MatchString(s) {
		return s
	}
	return ""
}

// text: vrije tekst ingekort tot max runes, zonder stuurtekens.
func text(s string, max int) string {
	s = strings.TrimSpace(s)
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "?")
	}
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, s)
	if utf8.RuneCountInString(s) > max {
		s = string([]rune(s)[:max])
	}
	return s
}

func domainText(s string) string {
	return strings.TrimSuffix(strings.ToLower(text(s, 253)), ".")
}

func unixTime(s string) (time.Time, error) {
	n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	if err != nil {
		return time.Time{}, fmt.Errorf("invalid timestamp %q", text(s, 30))
	}
	t := time.Unix(n, 0).UTC()
	if t.Year() < 2000 || t.Year() > 2200 {
		return time.Time{}, fmt.Errorf("timestamp out of range: %d", n)
	}
	return t, nil
}

func dmarcCharsetReader(label string, in io.Reader) (io.Reader, error) {
	switch strings.ToLower(strings.TrimSpace(label)) {
	case "utf-8", "utf8", "us-ascii", "ascii", "":
		return in, nil
	case "iso-8859-1", "latin1", "latin-1", "windows-1252", "cp1252":
		b, err := io.ReadAll(in)
		if err != nil {
			return nil, err
		}
		r := make([]rune, len(b))
		for i, c := range b {
			r[i] = rune(c)
		}
		return strings.NewReader(string(r)), nil
	}
	return nil, fmt.Errorf("unsupported charset %q", label)
}

func xmlDecoder(data []byte) *xml.Decoder {
	d := xml.NewDecoder(bytes.NewReader(data))
	d.Strict = true
	d.CharsetReader = dmarcCharsetReader
	return d
}

// ParseDMARCXML parst één aggregaterapport. DOCTYPE- en ENTITY-declaraties worden geweigerd.
func ParseDMARCXML(data []byte) (DMARCReport, error) {
	var r DMARCReport
	if len(data) > DMARCMaxXML {
		return r, fmt.Errorf("xml larger than %d bytes", DMARCMaxXML)
	}
	// Eerste ronde: alleen tokens; geen directives (DOCTYPE/ENTITY) en goedgevormd.
	d := xmlDecoder(data)
	records := 0
	for {
		tok, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return r, fmt.Errorf("xml: %w", err)
		}
		switch t := tok.(type) {
		case xml.Directive:
			return r, errors.New("xml: DOCTYPE/ENTITY declarations are not allowed")
		case xml.StartElement:
			if t.Name.Local == "record" {
				records++
				if records > DMARCMaxRecords {
					return r, fmt.Errorf("more than %d records", DMARCMaxRecords)
				}
			}
		}
	}
	var f xmlFeedback
	if err := xmlDecoder(data).Decode(&f); err != nil {
		return r, fmt.Errorf("xml: %w", err)
	}
	r.OrgName = text(f.Metadata.OrgName, 200)
	r.OrgEmail = text(f.Metadata.Email, 254)
	r.ReportID = text(f.Metadata.ReportID, 200)
	if r.OrgName == "" || r.ReportID == "" {
		return r, errors.New("report_metadata without org_name or report_id")
	}
	var err error
	if r.Begin, err = unixTime(f.Metadata.DateRange.Begin); err != nil {
		return r, fmt.Errorf("date_range begin: %w", err)
	}
	if r.End, err = unixTime(f.Metadata.DateRange.End); err != nil {
		return r, fmt.Errorf("date_range end: %w", err)
	}
	if r.End.Before(r.Begin) || r.End.Sub(r.Begin) > DMARCMaxPeriod {
		return r, errors.New("invalid date_range")
	}
	r.Errors = []string{}
	for i, e := range f.Metadata.Errors {
		if i >= 10 {
			break
		}
		if e = text(e, 500); e != "" {
			r.Errors = append(r.Errors, e)
		}
	}
	r.Domain = domainText(f.Policy.Domain)
	if !ValidDomain(r.Domain) {
		return r, fmt.Errorf("policy_published domain %q is invalid", text(f.Policy.Domain, 60))
	}
	r.P = word(f.Policy.P)
	if r.P == "" {
		r.P = "none"
	}
	r.SP = word(f.Policy.SP)
	r.ADKIM = word(f.Policy.ADKIM)
	r.ASPF = word(f.Policy.ASPF)
	if v, err := strconv.Atoi(strings.TrimSpace(f.Policy.Pct)); err == nil && v >= 0 && v <= 100 {
		r.Pct = &v
	}
	r.Records = make([]DMARCRecord, 0, len(f.Records))
	for _, x := range f.Records {
		ip, err := netip.ParseAddr(strings.TrimSpace(x.Row.SourceIP))
		if err != nil {
			return r, fmt.Errorf("record with invalid source_ip %q", text(x.Row.SourceIP, 60))
		}
		n, err := strconv.ParseInt(strings.TrimSpace(x.Row.Count), 10, 64)
		if err != nil || n < 0 || n > DMARCMaxCount {
			return r, fmt.Errorf("record with invalid count %q", text(x.Row.Count, 30))
		}
		rec := DMARCRecord{
			SourceIP:     ip.Unmap().String(),
			Count:        n,
			Disposition:  firstNonEmpty(word(x.Row.Policy.Disposition), "none"),
			DKIMAligned:  word(x.Row.Policy.DKIM) == "pass",
			SPFAligned:   word(x.Row.Policy.SPF) == "pass",
			HeaderFrom:   domainText(x.Identifiers.HeaderFrom),
			EnvelopeFrom: domainText(x.Identifiers.EnvelopeFrom),
			EnvelopeTo:   domainText(x.Identifiers.EnvelopeTo),
			Reasons:      []string{},
		}
		for i, re := range x.Row.Policy.Reasons {
			if i >= 5 {
				break
			}
			if t := word(re.Type); t != "" {
				if c := text(re.Comment, 200); c != "" {
					t += ": " + c
				}
				rec.Reasons = append(rec.Reasons, t)
			}
		}
		// Het eerste DKIM-resultaat dat slaagt (anders het eerste), en het SPF-resultaat (scope mfrom).
		for i, k := range x.Auth.DKIM {
			if i == 0 || (word(k.Result) == "pass" && rec.DKIMResult != "pass") {
				rec.DKIMDomain, rec.DKIMSelector, rec.DKIMResult = domainText(k.Domain), text(k.Selector, 63), word(k.Result)
			}
		}
		if len(x.Auth.SPF) > 0 {
			rec.SPFDomain, rec.SPFResult = domainText(x.Auth.SPF[0].Domain), word(x.Auth.SPF[0].Result)
		}
		r.Records = append(r.Records, rec)
	}
	return r, nil
}
