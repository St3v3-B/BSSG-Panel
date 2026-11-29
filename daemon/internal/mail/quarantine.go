package mail

import (
	"bufio"
	"context"
	"fmt"
	"mime"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Quarantaine = de hold-queue van Postfix. Rspamd (deploy/mail/rspamd/rspamd.local.lua) zet binnenkomende mail met
// actie reject of een virus op hold met de kopregel X-Panel-Quarantine; de daemon leest die queue met postqueue -j
// en de kopregels met postcat, en geeft vrij (postsuper -H) of verwijdert (postsuper -d … hold). Nooit iets buiten
// de hold-queue.

// QuarantineItem is één bericht in quarantaine (schema MailQuarantineItem).
type QuarantineItem struct {
	QueueID     string    `json:"queue_id"`
	ArrivalTime time.Time `json:"arrival_time"`
	Size        int64     `json:"size"`
	Sender      string    `json:"sender"`
	Recipients  []string  `json:"recipients"`
	From        string    `json:"from,omitempty"`
	Subject     string    `json:"subject,omitempty"`
	MessageID   string    `json:"message_id,omitempty"`
	Reason      string    `json:"reason"`
	Score       *float64  `json:"score,omitempty"`
	Symbols     []string  `json:"symbols"`
	Virus       string    `json:"virus,omitempty"`
}

// Quarantine is het antwoord van GET /api/mail/quarantine.
type Quarantine struct {
	Items      []QuarantineItem `json:"items"`
	TotalBytes int64            `json:"total_bytes"`
}

// QuarantineHeader is de naam van de kopregel die Rspamd zet.
const QuarantineHeader = "X-Panel-Quarantine"

// AllowMap is de bestandsnaam (in MAIL_DKIM_DIR, volume panel-mail-dkim) van de toegestane afzenders.
const AllowMap = "quarantine-allow.map"

type qHeaders struct {
	From, Subject, MessageID, Reason, Virus string
	Score                                   *float64
	Symbols                                 []string
}

var wordDecoder = &mime.WordDecoder{CharsetReader: charsetReader}

// decodeHeader decodeert RFC 2047 (best effort) en maakt er één regel van.
func decodeHeader(v string, n int) string {
	if d, err := wordDecoder.DecodeHeader(v); err == nil {
		v = d
	}
	return clip(strings.Join(strings.Fields(v), " "), n)
}

// ParseQuarantineHeader leest `reason=spam; score=16.20; symbols=A,B; virus=X`.
func ParseQuarantineHeader(v string, h *qHeaders) {
	for _, part := range strings.Split(v, ";") {
		k, val, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		val = strings.TrimSpace(val)
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "reason":
			if val == "spam" || val == "virus" {
				h.Reason = val
			}
		case "score":
			if f, err := strconv.ParseFloat(val, 64); err == nil {
				h.Score = &f
			}
		case "symbols":
			h.Symbols = nil
			for _, s := range strings.Split(val, ",") {
				if s = strings.TrimSpace(s); s != "" && len(h.Symbols) < 12 {
					h.Symbols = append(h.Symbols, clip(s, 80))
				}
			}
		case "virus":
			h.Virus = clip(val, 200)
		}
	}
}

var rePostcatDelim = regexp.MustCompile(`^\*\*\* ([A-Z ]+) (?:\S*/)?([0-9A-Za-z]{5,32}) \*\*\*$`)

// ParsePostcatHeaders leest de uitvoer van `postcat -e -h -q <id>…` en geeft per queue-id de kopregels die de
// quarantaine nodig heeft.
func ParsePostcatHeaders(out string) map[string]qHeaders {
	res := map[string]qHeaders{}
	var id string
	inHeaders := false
	var cur []string // ongevouwen kopregels van het huidige bericht
	flush := func() {
		if id == "" {
			return
		}
		h := qHeaders{Reason: "other", Symbols: []string{}}
		for _, l := range cur {
			k, v, ok := strings.Cut(l, ":")
			if !ok {
				continue
			}
			v = strings.TrimSpace(v)
			switch strings.ToLower(strings.TrimSpace(k)) {
			case "from":
				if h.From == "" {
					h.From = decodeHeader(v, 300)
				}
			case "subject":
				if h.Subject == "" {
					h.Subject = decodeHeader(v, 300)
				}
			case "message-id":
				if h.MessageID == "" {
					h.MessageID = clip(strings.Trim(v, "<> "), 300)
				}
			case strings.ToLower(QuarantineHeader):
				ParseQuarantineHeader(v, &h)
			}
		}
		res[id] = h
		cur = nil
	}
	sc := bufio.NewScanner(strings.NewReader(out))
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r")
		if m := rePostcatDelim.FindStringSubmatch(line); m != nil {
			if m[2] != id {
				flush()
				id = m[2]
			}
			inHeaders = m[1] == "MESSAGE CONTENTS"
			continue
		}
		if !inHeaders {
			continue
		}
		if line == "" {
			inHeaders = false
			continue
		}
		if (line[0] == ' ' || line[0] == '\t') && len(cur) > 0 {
			cur[len(cur)-1] += " " + strings.TrimSpace(line)
			continue
		}
		cur = append(cur, line)
	}
	flush()
	return res
}

// held geeft de berichten in de hold-queue (postqueue -j), oudste eerst.
func (s *Service) held(ctx context.Context) ([]QueueItem, error) {
	all, err := s.Queue(ctx)
	if err != nil {
		return nil, err
	}
	out := all[:0]
	for _, it := range all {
		if it.Queue == "hold" {
			out = append(out, it)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].ArrivalTime.Before(out[j].ArrivalTime) })
	return out, nil
}

func (s *Service) isHeld(ctx context.Context, id string) error {
	if !ValidQueueID(id) {
		return fmt.Errorf("%w: queue_id", ErrInvalid)
	}
	list, err := s.held(ctx)
	if err != nil {
		return err
	}
	for _, it := range list {
		if it.QueueID == id {
			return nil
		}
	}
	return ErrNotFound
}

// Quarantine geeft alle berichten in quarantaine met hun kopregels (gecachet per queue-id).
func (s *Service) Quarantine(ctx context.Context) (Quarantine, error) {
	list, err := s.held(ctx)
	if err != nil {
		return Quarantine{}, err
	}
	s.qMu.Lock()
	if s.qCache == nil {
		s.qCache = map[string]qHeaders{}
	}
	var missing []string
	present := map[string]bool{}
	for _, it := range list {
		present[it.QueueID] = true
		if _, ok := s.qCache[it.QueueID]; !ok {
			missing = append(missing, it.QueueID)
		}
	}
	for id := range s.qCache {
		if !present[id] {
			delete(s.qCache, id)
		}
	}
	s.qMu.Unlock()
	for len(missing) > 0 {
		n := min(len(missing), 100)
		argv := append([]string{"postcat", "-e", "-h", "-q"}, missing[:n]...)
		out, _, err := s.execOut(ctx, s.cfg.Postfix, nil, argv...)
		if err != nil && out == "" {
			return Quarantine{}, err
		}
		parsed := ParsePostcatHeaders(out)
		s.qMu.Lock()
		for _, id := range missing[:n] {
			if h, ok := parsed[id]; ok {
				s.qCache[id] = h
			}
		}
		s.qMu.Unlock()
		missing = missing[n:]
	}
	res := Quarantine{Items: []QuarantineItem{}}
	s.qMu.Lock()
	defer s.qMu.Unlock()
	for _, it := range list {
		h, ok := s.qCache[it.QueueID]
		if !ok {
			h = qHeaders{Reason: "other", Symbols: []string{}}
		}
		res.Items = append(res.Items, QuarantineItem{QueueID: it.QueueID, ArrivalTime: it.ArrivalTime, Size: it.Size, Sender: lower(it.Sender), Recipients: lowerAll(it.Recipients),
			From: h.From, Subject: h.Subject, MessageID: h.MessageID, Reason: h.Reason, Score: h.Score, Symbols: append([]string{}, h.Symbols...), Virus: h.Virus})
		res.TotalBytes += it.Size
	}
	return res, nil
}

func lowerAll(a []string) []string {
	out := make([]string, 0, len(a))
	for _, x := range a {
		out = append(out, lower(x))
	}
	return out
}

// QuarantinePreview geeft een veilige tekstweergave van een bericht in quarantaine.
func (s *Service) QuarantinePreview(ctx context.Context, id string) (Preview, error) {
	if err := s.isHeld(ctx, id); err != nil {
		return Preview{}, err
	}
	out, err := s.exec(ctx, s.cfg.Postfix, nil, "postcat", "-b", "-h", "-q", id)
	if err != nil {
		return Preview{}, err
	}
	return ParsePreview(stripPostcat(out, id), len(out) >= 8<<20), nil
}

// stripPostcat haalt de scheidingsregels van postcat (`*** MESSAGE CONTENTS hold/<id> ***` e.d.) weg.
func stripPostcat(out, id string) []byte {
	var b strings.Builder
	sc := bufio.NewScanner(strings.NewReader(out))
	sc.Buffer(make([]byte, 64<<10), 8<<20)
	for sc.Scan() {
		l := sc.Text()
		if m := rePostcatDelim.FindStringSubmatch(strings.TrimRight(l, "\r")); m != nil && m[2] == id {
			continue
		}
		b.WriteString(l)
		b.WriteString("\r\n")
	}
	return []byte(b.String())
}

// ReleaseQuarantined geeft een bericht vrij: postsuper -H (naar de deferred-queue) en postqueue -i (meteen
// proberen). Er volgt geen nieuwe scan; het bericht gaat naar de oorspronkelijke ontvangers.
func (s *Service) ReleaseQuarantined(ctx context.Context, id string) error {
	if err := s.isHeld(ctx, id); err != nil {
		return err
	}
	if _, err := s.exec(ctx, s.cfg.Postfix, nil, "postsuper", "-H", id); err != nil {
		return err
	}
	_, _ = s.exec(ctx, s.cfg.Postfix, nil, "postqueue", "-i", id)
	s.forget(id)
	return nil
}

// DeleteQuarantined verwijdert een bericht uit de hold-queue.
func (s *Service) DeleteQuarantined(ctx context.Context, id string) error {
	if err := s.isHeld(ctx, id); err != nil {
		return err
	}
	out, stderr, err := s.execOut(ctx, s.cfg.Postfix, nil, "postsuper", "-d", id, "hold")
	if strings.Contains(out+stderr, "Deleted: 0 messages") {
		return ErrNotFound
	}
	if err == nil {
		s.forget(id)
	}
	return err
}

func (s *Service) forget(id string) {
	s.qMu.Lock()
	delete(s.qCache, id)
	s.qMu.Unlock()
}

// PruneQuarantine verwijdert berichten ouder dan maxAge en daarna de oudste tot de totale grootte ≤ maxBytes.
func (s *Service) PruneQuarantine(ctx context.Context, maxAge time.Duration, maxBytes int64) ([]string, error) {
	if maxAge < time.Hour || maxBytes < 1<<20 {
		return nil, fmt.Errorf("%w: max_age_seconds ≥ 3600 and max_bytes ≥ 1 MiB", ErrInvalid)
	}
	list, err := s.held(ctx)
	if err != nil {
		return nil, err
	}
	var total int64
	for _, it := range list {
		total += it.Size
	}
	cutoff := time.Now().Add(-maxAge)
	del := []string{}
	for _, it := range list { // oudste eerst
		if it.ArrivalTime.Before(cutoff) || total > maxBytes {
			del = append(del, it.QueueID)
			total -= it.Size
		}
	}
	if len(del) == 0 {
		return del, nil
	}
	if _, err := s.exec(ctx, s.cfg.Postfix, strings.NewReader(strings.Join(del, "\n")+"\n"), "postsuper", "-d", "-", "hold"); err != nil {
		return nil, err
	}
	for _, id := range del {
		s.forget(id)
	}
	return del, nil
}

// AllowEntry is één toegestane afzender: mail van Sender (adres of `@domein`) aan Domain.
type AllowEntry struct {
	Domain string `json:"domain"`
	Sender string `json:"sender"`
}

// ValidAllowSender: lowercase adres of `@domein`.
func ValidAllowSender(s string) bool {
	if d, ok := strings.CutPrefix(s, "@"); ok {
		return ValidDomain(d)
	}
	return ValidAddress(s)
}

// RenderAllowMap maakt de inhoud van quarantine-allow.map (een Rspamd set-map, één sleutel per regel).
func RenderAllowMap(entries []AllowEntry) (string, error) {
	keys := make([]string, 0, len(entries))
	seen := map[string]bool{}
	for _, e := range entries {
		d, snd := lower(e.Domain), lower(e.Sender)
		if !ValidDomain(d) || !ValidAllowSender(snd) {
			return "", fmt.Errorf("%w: allowlist entry %q:%q", ErrInvalid, e.Domain, e.Sender)
		}
		k := d + ":" + snd
		if !seen[k] {
			seen[k] = true
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString("# managed by panel-daemon: <recipient domain>:<sender address or @domain>\n")
	for _, k := range keys {
		b.WriteString(k + "\n")
	}
	return b.String(), nil
}

// PutAllowlist vervangt de toegestane afzenders (alleen schrijven als er iets verandert; Rspamd leest de map zelf).
func (s *Service) PutAllowlist(ctx context.Context, entries []AllowEntry) error {
	if len(entries) > 100000 {
		return fmt.Errorf("%w: too many entries", ErrInvalid)
	}
	content, err := RenderAllowMap(entries)
	if err != nil {
		return err
	}
	s.dkimMu.Lock()
	defer s.dkimMu.Unlock()
	if cur, err := s.exec(ctx, s.cfg.Rspamd, nil, "cat", "--", s.cfg.DKIMDir+"/"+AllowMap); err == nil && cur == content {
		return nil
	}
	return s.writeFile(ctx, AllowMap, []byte(content))
}
