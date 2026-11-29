package mail

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"panel/daemon/internal/engine"
)

// LogSource leest de Docker-logs van een container vanaf since (met tijdstempels). engine.Docker voldoet via de
// adapter; tests gebruiken FakeDocker.Logs.
type LogSource interface {
	LogsSince(ctx context.Context, id string, since time.Time) (io.ReadCloser, error)
}

func (a dockerAdapter) LogsSince(ctx context.Context, id string, since time.Time) (io.ReadCloser, error) {
	return a.d.LogsSince(ctx, id, since)
}

// Event is één gebeurtenis voor de message trace (schema MailEvent).
type Event struct {
	Time          time.Time `json:"time"`
	Source        string    `json:"source"`
	Kind          string    `json:"kind"`
	QueueID       string    `json:"queue_id,omitempty"`
	Service       string    `json:"service,omitempty"`
	Client        string    `json:"client,omitempty"`
	Authenticated bool      `json:"authenticated,omitempty"`
	MessageID     string    `json:"message_id,omitempty"`
	Sender        *string   `json:"sender,omitempty"`
	Recipient     string    `json:"recipient,omitempty"`
	OrigTo        string    `json:"orig_to,omitempty"`
	Relay         string    `json:"relay,omitempty"`
	DSN           string    `json:"dsn,omitempty"`
	Detail        string    `json:"detail,omitempty"`
	Size          int64     `json:"size,omitempty"`
	Nrcpt         int       `json:"nrcpt,omitempty"`
	NewQueueID    string    `json:"new_queue_id,omitempty"`
	Action        string    `json:"action,omitempty"`
	Score         *float64  `json:"score,omitempty"`
	Symbols       []string  `json:"symbols,omitempty"`
	Subject       string    `json:"subject,omitempty"`
	Recipients    []string  `json:"recipients,omitempty"`
	Virus         string    `json:"virus,omitempty"`
	// auth_failed (Dovecot/Postfix): IP van de client, geprobeerde gebruikersnaam en het aantal pogingen.
	IP       string `json:"ip,omitempty"`
	User     string `json:"user,omitempty"`
	Attempts int    `json:"attempts,omitempty"`
	// ratelimit (Rspamd): venster (hour/day), limiet, al verstuurd in het venster en geweigerd (incl. dit bericht).
	Window  string `json:"window,omitempty"`
	Limit   int    `json:"limit,omitempty"`
	Sent    int    `json:"sent,omitempty"`
	Refused int    `json:"refused,omitempty"`
}

// Events is het antwoord van GET /api/mail/events.
type Events struct {
	Events []Event   `json:"events"`
	Cursor time.Time `json:"cursor"`
	More   bool      `json:"more"`
}

const (
	maxDetail = 500
	// eventLag: regels die jonger zijn dan dit worden nog niet gelezen, zodat regels van twee containers die bijna
	// tegelijk binnenkomen niet over de cursor heen vallen.
	eventLag = 2 * time.Second
)

var (
	reProg     = regexp.MustCompile(`\b(postfix(?:/[A-Za-z0-9_.-]+)*)\[\d+\]: (.*)$`)
	reNoQueue  = regexp.MustCompile(`^NOQUEUE: (?:milter-)?reject: (\S+) from (\S+?): (.*?); from=<([^>]*)> to=<([^>]*)>`)
	reQID      = regexp.MustCompile(`^([0-9A-Za-z]{5,32}): (.*)$`)
	reClient   = regexp.MustCompile(`^client=(\S+?)(?:,|$)(?:.*?sasl_username=([^,\s]+))?`)
	rePickup   = regexp.MustCompile(`^uid=\d+ from=<([^>]*)>`)
	reMsgID    = regexp.MustCompile(`^message-id=<?([^>\s]*)>?`)
	reMilter   = regexp.MustCompile(`^milter-(hold|reject|discard): (\S+) from (\S+?): (.*?); from=<([^>]*)> to=<([^>]*)>`)
	reReject   = regexp.MustCompile(`^reject: (\S+) from (\S+?): (.*?); from=<([^>]*)> to=<([^>]*)>`)
	reQueued   = regexp.MustCompile(`^from=<([^>]*)>, size=(\d+), nrcpt=(\d+)`)
	reExpired  = regexp.MustCompile(`^from=<([^>]*)>, status=expired`)
	reDelivery = regexp.MustCompile(`^to=<([^>]*)>, (?:orig_to=<([^>]*)>, )?relay=([^,]+), .*?dsn=([^,]+), status=(\w+)(?: \((.*)\))?$`)
	reNotice   = regexp.MustCompile(`^sender (?:non-delivery|delivery status|delay) notification: ([0-9A-Za-z]{5,32})`)
	reDSN      = regexp.MustCompile(`\b([245]\.\d{1,3}\.\d{1,3})\b`)
	reHoldHdr  = regexp.MustCompile(`^hold: (.*?); from=<([^>]*)> to=<([^>]*)>`)
	reSASLFail = regexp.MustCompile(`^warning: [^\s\[]*\[([0-9A-Fa-f.:]+)\]: SASL (\S+) authentication failed`)
	// Dovecot-loginprocessen (2.3): "imap-login: Disconnected: … (auth failed, 3 attempts in 12 secs): user=<a@b>, method=PLAIN, rip=…".
	reDovecotFail = regexp.MustCompile(`\b(imap|pop3|managesieve|submission)-login: (?:Info: )?.*?\(auth failed, (\d+) attempts? in \d+ secs?\)(.*)$`)
	reDovecotUser = regexp.MustCompile(`\buser=<([^>]{0,254})>`)
	reDovecotRIP  = regexp.MustCompile(`\brip=([0-9A-Fa-f.:]+)`)
)

// ValidIP: IPv4 of IPv6 zonder zone.
func ValidIP(s string) bool {
	ip := net.ParseIP(s)
	return ip != nil && !strings.Contains(s, "%")
}

func normIP(s string) string {
	ip := net.ParseIP(s)
	if ip == nil {
		return ""
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.String()
	}
	return ip.String()
}

// ParseDovecotLine leest een mislukte login van een Dovecot-loginproces (imap, pop3, managesieve).
func ParseDovecotLine(t time.Time, line string) (Event, bool) {
	m := reDovecotFail.FindStringSubmatch(line)
	if m == nil {
		return Event{}, false
	}
	rip := reDovecotRIP.FindStringSubmatch(m[3])
	if rip == nil || !ValidIP(rip[1]) {
		return Event{}, false
	}
	n, _ := strconv.Atoi(m[2])
	if n < 1 {
		return Event{}, false
	}
	if n > 1000 {
		n = 1000
	}
	svc := m[1]
	if svc == "managesieve" {
		svc = "sieve"
	}
	ev := Event{Time: t, Source: "dovecot", Kind: "auth_failed", Service: svc, IP: normIP(rip[1]), Attempts: n}
	if u := reDovecotUser.FindStringSubmatch(m[3]); u != nil {
		ev.User = clip(lower(u[1]), 254)
	}
	return ev, true
}

func clip(s string, n int) string {
	s = strings.ToValidUTF8(strings.TrimSpace(s), "?")
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && (s[cut]&0xC0) == 0x80 {
		cut--
	}
	return s[:cut] + "…"
}

func strp(s string) *string { return &s }

func lower(s string) string { return strings.ToLower(strings.TrimSpace(s)) }

// splitDockerLine haalt de Docker-tijdstempel van een regel.
func splitDockerLine(line string) (time.Time, string, bool) {
	ts, rest, ok := strings.Cut(line, " ")
	if !ok {
		return time.Time{}, "", false
	}
	t, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return time.Time{}, "", false
	}
	return t.UTC(), rest, true
}

// ParsePostfixLine zet één logregel van Postfix (zonder Docker-tijdstempel) om in een gebeurtenis; ok=false voor
// regels die niets voor de trace betekenen.
func ParsePostfixLine(t time.Time, line string) (Event, bool) {
	m := reProg.FindStringSubmatch(line)
	if m == nil {
		return Event{}, false
	}
	parts := strings.Split(m[1], "/")
	program := parts[len(parts)-1]
	service := program
	if len(parts) > 2 {
		service = parts[1]
	}
	msg := m[2]
	ev := Event{Time: t, Source: "postfix", Service: service}
	if program == "smtpd" {
		if c := reSASLFail.FindStringSubmatch(msg); c != nil && ValidIP(c[1]) {
			ev.Kind, ev.IP, ev.Attempts, ev.Detail = "auth_failed", normIP(c[1]), 1, "SASL "+clip(c[2], 20)+" authentication failed"
			return ev, true
		}
	}
	if n := reNoQueue.FindStringSubmatch(msg); n != nil {
		ev.Kind, ev.Client, ev.Detail = "rejected", n[2], clip(n[3], maxDetail)
		ev.Sender, ev.Recipient = strp(lower(n[4])), lower(n[5])
		ev.DSN = reDSN.FindString(n[3])
		return ev, true
	}
	q := reQID.FindStringSubmatch(msg)
	if q == nil || !ValidQueueID(q[1]) {
		return Event{}, false
	}
	ev.QueueID, msg = q[1], q[2]
	switch {
	case program == "smtpd" && strings.HasPrefix(msg, "client="):
		c := reClient.FindStringSubmatch(msg)
		if c == nil {
			return Event{}, false
		}
		ev.Kind, ev.Client, ev.Authenticated = "connect", c[1], c[2] != ""
	case program == "pickup":
		c := rePickup.FindStringSubmatch(msg)
		if c == nil {
			return Event{}, false
		}
		ev.Kind, ev.Sender = "pickup", strp(lower(c[1]))
	case strings.HasPrefix(msg, "message-id="):
		ev.Kind, ev.MessageID = "message_id", clip(reMsgID.FindStringSubmatch(msg)[1], 300)
		if ev.MessageID == "" {
			return Event{}, false
		}
	case strings.HasPrefix(msg, "milter-"):
		c := reMilter.FindStringSubmatch(msg)
		if c == nil {
			return Event{}, false
		}
		ev.Kind = map[string]string{"hold": "held", "reject": "rejected", "discard": "discarded"}[c[1]]
		ev.Client, ev.Detail, ev.Sender, ev.Recipient = c[3], clip(c[4], maxDetail), strp(lower(c[5])), lower(c[6])
		ev.DSN = reDSN.FindString(c[4])
	case strings.HasPrefix(msg, "reject: "):
		c := reReject.FindStringSubmatch(msg)
		if c == nil {
			return Event{}, false
		}
		ev.Kind, ev.Client, ev.Detail, ev.Sender, ev.Recipient = "rejected", c[2], clip(c[3], maxDetail), strp(lower(c[4])), lower(c[5])
		ev.DSN = reDSN.FindString(c[3])
	case strings.HasPrefix(msg, "hold: "):
		c := reHoldHdr.FindStringSubmatch(msg)
		if c == nil {
			return Event{}, false
		}
		ev.Kind, ev.Detail, ev.Sender, ev.Recipient = "held", clip(c[1], maxDetail), strp(lower(c[2])), lower(c[3])
	case reQueued.MatchString(msg):
		c := reQueued.FindStringSubmatch(msg)
		ev.Kind, ev.Sender = "queued", strp(lower(c[1]))
		ev.Size, _ = strconv.ParseInt(c[2], 10, 64)
		ev.Nrcpt, _ = strconv.Atoi(c[3])
	case reExpired.MatchString(msg):
		ev.Kind, ev.Sender, ev.Detail = "expired", strp(lower(reExpired.FindStringSubmatch(msg)[1])), "expired, returned to sender"
	case strings.HasPrefix(msg, "to=<"):
		c := reDelivery.FindStringSubmatch(msg)
		if c == nil {
			return Event{}, false
		}
		switch c[5] {
		case "sent":
			ev.Kind = "delivered"
		case "deferred":
			ev.Kind = "deferred"
		case "bounced", "undeliverable":
			ev.Kind = "bounced"
		default:
			return Event{}, false
		}
		ev.Recipient, ev.OrigTo, ev.Relay, ev.DSN, ev.Detail = lower(c[1]), lower(c[2]), clip(c[3], 200), c[4], clip(c[6], maxDetail)
	case reNotice.MatchString(msg):
		ev.Kind, ev.NewQueueID, ev.Detail = "bounce_notice", reNotice.FindStringSubmatch(msg)[1], clip(msg, maxDetail)
	case msg == "released from hold":
		ev.Kind = "released"
	case msg == "placed on hold":
		ev.Kind = "held"
		ev.Detail = "placed on hold"
	case msg == "removed":
		ev.Kind = "removed"
		if program == "postsuper" {
			ev.Kind = "deleted"
		}
	default:
		return Event{}, false
	}
	return ev, true
}

// rspamdTrace is de JSON van een `PANEL_TRACE`-regel uit deploy/mail/rspamd/rspamd.local.lua.
type rspamdTrace struct {
	QID     string   `json:"qid"`
	Action  string   `json:"action"`
	Score   *float64 `json:"score"`
	Symbols []string `json:"symbols"`
	Subject string   `json:"subject"`
	From    string   `json:"from"`
	Rcpts   []string `json:"rcpts"`
	MsgID   string   `json:"msgid"`
	Auth    bool     `json:"auth"`
	Virus   string   `json:"virus"`
}

// rspamdRateLimit is de JSON van een `PANEL_RATELIMIT`-regel (uitgaande limiet overschreden).
type rspamdRateLimit struct {
	User        string `json:"user"`
	QID         string `json:"qid"`
	N           int    `json:"n"`
	Window      string `json:"window"`
	Limit       int    `json:"limit"`
	Hour        int    `json:"hour"`
	Day         int    `json:"day"`
	RefusedHour int    `json:"refused_hour"`
	RefusedDay  int    `json:"refused_day"`
}

func parseRateLimit(t time.Time, js string) (Event, bool) {
	var r rspamdRateLimit
	if json.Unmarshal([]byte(strings.TrimSpace(js)), &r) != nil || (r.Window != "hour" && r.Window != "day") || !ValidAddress(lower(r.User)) {
		return Event{}, false
	}
	ev := Event{Time: t, Source: "rspamd", Kind: "ratelimit", Authenticated: true, Sender: strp(lower(r.User)), Nrcpt: r.N, Window: r.Window, Limit: r.Limit}
	if ValidQueueID(r.QID) {
		ev.QueueID = r.QID
	}
	if r.Window == "hour" {
		ev.Sent, ev.Refused = r.Hour, r.RefusedHour
	} else {
		ev.Sent, ev.Refused = r.Day, r.RefusedDay
	}
	return ev, true
}

// ParseRspamdLine leest een `PANEL_TRACE {json}`- of `PANEL_RATELIMIT {json}`-regel van Rspamd.
func ParseRspamdLine(t time.Time, line string) (Event, bool) {
	if _, js, ok := strings.Cut(line, "PANEL_RATELIMIT "); ok {
		return parseRateLimit(t, js)
	}
	_, js, ok := strings.Cut(line, "PANEL_TRACE ")
	if !ok {
		return Event{}, false
	}
	var r rspamdTrace
	if json.Unmarshal([]byte(strings.TrimSpace(js)), &r) != nil {
		return Event{}, false
	}
	ev := Event{Time: t, Source: "rspamd", Kind: "scanned", Action: clip(r.Action, 40), Score: r.Score, Subject: clip(r.Subject, 300),
		MessageID: clip(strings.Trim(r.MsgID, "<> "), 300), Authenticated: r.Auth, Virus: clip(r.Virus, 200)}
	if ValidQueueID(r.QID) {
		ev.QueueID = r.QID
	}
	if r.From != "" {
		ev.Sender = strp(lower(r.From))
	}
	for i, s := range r.Symbols {
		if i >= 12 {
			break
		}
		ev.Symbols = append(ev.Symbols, clip(s, 80))
	}
	for i, a := range r.Rcpts {
		if i >= 100 {
			break
		}
		ev.Recipients = append(ev.Recipients, clip(lower(a), 254))
	}
	return ev, true
}

type parseFn func(time.Time, string) (Event, bool)

// readEvents leest de logs van één container vanaf since: alleen regels met tijdstempel in (since, until], hoogstens
// limit gebeurtenissen. last = tijdstempel van de laatst gelezen regel; full = limit bereikt.
func readEvents(r io.Reader, since, until time.Time, limit int, parse parseFn) (evs []Event, last time.Time, full bool, err error) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		t, rest, ok := splitDockerLine(sc.Text())
		if !ok || !t.After(since) {
			continue
		}
		if t.After(until) {
			break
		}
		if ev, ok := parse(t, rest); ok {
			if len(evs) >= limit {
				return evs, last, true, nil
			}
			evs = append(evs, ev)
		}
		last = t
	}
	return evs, last, false, sc.Err()
}

// Events geeft de trace-gebeurtenissen van Postfix en Rspamd na since (nul = 24 uur terug), max limit.
func (s *Service) Events(ctx context.Context, since time.Time, limit int) (Events, error) {
	if limit <= 0 || limit > 20000 {
		limit = 5000
	}
	now := time.Now().UTC()
	if since.IsZero() {
		since = now.Add(-24 * time.Hour)
	}
	until := now.Add(-eventLag)
	out := Events{Events: []Event{}, Cursor: since}
	src, ok := s.dock.(LogSource)
	if !ok {
		return out, errors.New("docker logs are not available")
	}
	list, err := s.containers(ctx)
	if err != nil {
		return out, err
	}
	type res struct {
		evs  []Event
		last time.Time
		full bool
	}
	var all []res
	for _, name := range []struct {
		c string
		p parseFn
	}{{s.cfg.Postfix, ParsePostfixLine}, {s.cfg.Rspamd, ParseRspamdLine}, {s.cfg.Dovecot, ParseDovecotLine}} {
		var id string
		for _, c := range list {
			if c.Name == name.c {
				id = c.ID
			}
		}
		if id == "" {
			continue
		}
		rc, err := src.LogsSince(ctx, id, since)
		if err != nil {
			if errors.Is(err, engine.ErrNotFound) {
				continue
			}
			return out, err
		}
		evs, last, full, err := readEvents(rc, since, until, limit, name.p)
		rc.Close()
		if err != nil {
			return out, err
		}
		all = append(all, res{evs, last, full})
	}
	merged := []Event{}
	more := false
	bound := time.Time{} // bij een afgekapte bron: niets na diens laatste regel teruggeven
	for _, r := range all {
		merged = append(merged, r.evs...)
		if r.full && (bound.IsZero() || r.last.Before(bound)) {
			bound, more = r.last, true
		}
		if r.last.After(out.Cursor) {
			out.Cursor = r.last
		}
	}
	sort.SliceStable(merged, func(i, j int) bool { return merged[i].Time.Before(merged[j].Time) })
	if !bound.IsZero() {
		n := sort.Search(len(merged), func(i int) bool { return merged[i].Time.After(bound) })
		merged = merged[:n]
		out.Cursor = bound
	}
	if len(merged) > limit {
		// Alleen gebeurtenissen strikt vóór de eerste die buiten de limiet valt: de volgende pagina begint na de
		// cursor, dus gebeurtenissen met dezelfde tijd mogen niet half op deze pagina staan.
		first := merged[limit].Time
		k := sort.Search(limit, func(i int) bool { return !merged[i].Time.Before(first) })
		if k == 0 {
			k = limit
		}
		merged, more = merged[:k], true
		out.Cursor = merged[k-1].Time
	}
	out.Events, out.More = merged, more
	return out, nil
}
