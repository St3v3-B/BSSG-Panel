package webmail

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message"
	"github.com/emersion/go-message/mail"
	"github.com/emersion/go-message/textproto"
)

// Addr is een naam + adres.
type Addr struct {
	Name    string `json:"name,omitempty"`
	Address string `json:"address"`
}

// MessageSummary is een bericht in de lijst. Message-ID's staan zonder < >.
type MessageSummary struct {
	UID            uint32    `json:"uid"`
	Folder         string    `json:"folder"`
	MessageID      string    `json:"message_id,omitempty"`
	InReplyTo      string    `json:"in_reply_to,omitempty"`
	References     []string  `json:"references"`
	Subject        string    `json:"subject"`
	From           Addr      `json:"from"`
	To             []Addr    `json:"to"`
	Cc             []Addr    `json:"cc"`
	Date           time.Time `json:"date"`
	Size           int64     `json:"size"`
	Flags          []string  `json:"flags"`
	HasAttachments bool      `json:"has_attachments"`
	Preview        string    `json:"preview"`
}

// MessageList is een pagina berichten (nieuwste eerst).
type MessageList struct {
	Items      []MessageSummary `json:"items"`
	NextCursor *uint32          `json:"next_cursor,omitempty"`
}

const (
	// DefaultLimit / MaxLimit van de berichtenlijst.
	DefaultLimit = 50
	MaxLimit     = 200
	// MaxViewSize: groter bericht wordt niet volledig geopend (413).
	MaxViewSize = 64 << 20
	previewLen  = 200
	previewRead = 4096
)

var refsSection = &imap.FetchItemBodySection{Specifier: imap.PartSpecifierHeader, HeaderFields: []string{"References"}, Peek: true}

func summaryFetch() *imap.FetchOptions {
	return &imap.FetchOptions{
		UID: true, Flags: true, Envelope: true, RFC822Size: true, InternalDate: true,
		BodyStructure: &imap.FetchItemBodyStructure{Extended: true},
		BodySection:   []*imap.FetchItemBodySection{refsSection},
	}
}

// Messages geeft een pagina berichten uit folder, nieuwste (hoogste UID) eerst. cursor = de next_cursor van de
// vorige pagina (alleen UIDs kleiner dan cursor); search in de zoektaal van ParseSearch.
func (s *Service) Messages(ctx context.Context, mailbox, folder string, cursor uint32, limit int, search string) (MessageList, error) {
	out := MessageList{Items: []MessageSummary{}}
	if err := ValidateFolder(folder); err != nil {
		return out, err
	}
	if limit <= 0 {
		limit = DefaultLimit
	}
	if limit > MaxLimit {
		limit = MaxLimit
	}
	crit, err := ParseSearch(search, time.Local)
	if err != nil {
		return out, err
	}
	if cursor == 1 {
		return out, nil
	}
	if cursor > 1 {
		crit.UID = append(crit.UID, imap.UIDSet{imap.UIDRange{Start: 1, Stop: imap.UID(cursor - 1)}})
	}
	err = s.with(ctx, mailbox, func(c *imapclient.Client) error {
		sel, err := c.Select(folder, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			return err
		}
		if sel.NumMessages == 0 {
			return nil
		}
		data, err := c.UIDSearch(crit, nil).Wait()
		if err != nil {
			return err
		}
		uids := data.AllUIDs()
		slices.SortFunc(uids, func(a, b imap.UID) int { return int(int64(b) - int64(a)) })
		if len(uids) > limit {
			nc := uint32(uids[limit-1])
			out.NextCursor = &nc
			uids = uids[:limit]
		}
		if len(uids) == 0 {
			return nil
		}
		items, err := fetchSummaries(c, folder, uids, true)
		if err != nil {
			return err
		}
		out.Items = items
		return nil
	})
	return out, err
}

// fetchSummaries haalt de samenvattingen van uids (volgorde van uids aangehouden; verdwenen berichten ontbreken).
func fetchSummaries(c *imapclient.Client, folder string, uids []imap.UID, preview bool) ([]MessageSummary, error) {
	bufs, err := c.Fetch(imap.UIDSetNum(uids...), summaryFetch()).Collect()
	if err != nil {
		return nil, err
	}
	byUID := map[imap.UID]*imapclient.FetchMessageBuffer{}
	for _, b := range bufs {
		byUID[b.UID] = b
	}
	type pv struct {
		uid  imap.UID
		info textPart
	}
	groups := map[string][]pv{}
	var out []MessageSummary
	idx := map[imap.UID]int{}
	for _, u := range uids {
		b := byUID[u]
		if b == nil {
			continue
		}
		sum := toSummary(folder, b)
		idx[u] = len(out)
		out = append(out, sum)
		if preview && b.BodyStructure != nil {
			if tp, ok := previewPart(b.BodyStructure); ok {
				k := partString(tp.path)
				groups[k] = append(groups[k], pv{u, tp})
			}
		}
	}
	// Per part-pad één FETCH met de eerste 4 KiB.
	keys := make([]string, 0, len(groups))
	for k := range groups {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		g := groups[k]
		set := make([]imap.UID, len(g))
		for i, p := range g {
			set[i] = p.uid
		}
		sec := &imap.FetchItemBodySection{Part: g[0].info.path, Partial: &imap.SectionPartial{Offset: 0, Size: previewRead}, Peek: true}
		pbufs, err := c.Fetch(imap.UIDSetNum(set...), &imap.FetchOptions{UID: true, BodySection: []*imap.FetchItemBodySection{sec}}).Collect()
		if err != nil {
			return nil, err
		}
		info := map[imap.UID]textPart{}
		for _, p := range g {
			info[p.uid] = p.info
		}
		for _, pb := range pbufs {
			i, ok := idx[pb.UID]
			if !ok || len(pb.BodySection) == 0 {
				continue
			}
			out[i].Preview = makePreview(pb.BodySection[0].Bytes, info[pb.UID])
		}
	}
	return out, nil
}

func toSummary(folder string, b *imapclient.FetchMessageBuffer) MessageSummary {
	s := MessageSummary{
		UID: uint32(b.UID), Folder: folder, Size: b.RFC822Size, References: []string{}, To: []Addr{}, Cc: []Addr{},
		Flags: []string{},
	}
	for _, f := range b.Flags {
		if f == imap.Flag(`\Recent`) {
			continue
		}
		s.Flags = append(s.Flags, string(f))
	}
	if e := b.Envelope; e != nil {
		s.Subject = oneLine(e.Subject, 1000)
		s.MessageID = e.MessageID
		if len(e.InReplyTo) > 0 {
			s.InReplyTo = e.InReplyTo[0]
		}
		if len(e.From) > 0 {
			s.From = toAddr(e.From[0])
		} else if len(e.Sender) > 0 {
			s.From = toAddr(e.Sender[0])
		}
		s.To = toAddrs(e.To)
		s.Cc = toAddrs(e.Cc)
		s.Date = e.Date
	}
	if s.Date.IsZero() {
		s.Date = b.InternalDate
	}
	s.Date = s.Date.UTC()
	if raw := b.FindBodySection(refsSection); len(raw) > 0 {
		if h, err := textproto.ReadHeader(bufio.NewReader(bytes.NewReader(raw))); err == nil {
			mh := mail.Header{Header: message.Header{Header: h}}
			if ids, err := mh.MsgIDList("References"); err == nil && ids != nil {
				s.References = ids
			}
		}
	}
	if b.BodyStructure != nil {
		s.HasAttachments = hasAttachments(b.BodyStructure)
	}
	return s
}

func toAddr(a imap.Address) Addr {
	addr := a.Addr()
	return Addr{Name: oneLine(a.Name, 200), Address: addr}
}

func toAddrs(l []imap.Address) []Addr {
	out := []Addr{}
	for _, a := range l {
		if a.IsGroupStart() || a.IsGroupEnd() || a.Mailbox == "" {
			continue
		}
		out = append(out, toAddr(a))
	}
	return out
}

func isAttachmentPart(sp *imap.BodyStructureSinglePart) bool {
	if d := sp.Disposition(); d != nil && strings.EqualFold(d.Value, "attachment") {
		return true
	}
	if sp.MediaType() == "message/rfc822" {
		return true
	}
	return sp.Filename() != "" && sp.ID == ""
}

func hasAttachments(bs imap.BodyStructure) bool {
	found := false
	bs.Walk(func(_ []int, part imap.BodyStructure) bool {
		if sp, ok := part.(*imap.BodyStructureSinglePart); ok && isAttachmentPart(sp) {
			found = true
		}
		return !found
	})
	return found
}

type textPart struct {
	path     []int
	encoding string
	charset  string
	html     bool
}

// previewPart: het eerste text/plain-deel dat geen bijlage is, anders het eerste text/html-deel.
func previewPart(bs imap.BodyStructure) (textPart, bool) {
	var plain, html *textPart
	bs.Walk(func(path []int, part imap.BodyStructure) bool {
		sp, ok := part.(*imap.BodyStructureSinglePart)
		if !ok {
			return true
		}
		if isAttachmentPart(sp) {
			return true
		}
		tp := textPart{path: append([]int(nil), path...), encoding: strings.ToLower(sp.Encoding), charset: sp.Params["charset"]}
		switch sp.MediaType() {
		case "text/plain":
			if plain == nil {
				plain = &tp
			}
		case "text/html":
			if html == nil {
				tp.html = true
				html = &tp
			}
		}
		return true
	})
	if plain != nil {
		return *plain, true
	}
	if html != nil {
		return *html, true
	}
	return textPart{}, false
}

func makePreview(raw []byte, tp textPart) string {
	b := decodePartial(raw, tp.encoding)
	txt := toUTF8(b, tp.charset)
	if tp.html {
		txt = htmlToText(txt)
	}
	return snippet(txt, previewLen)
}

// snippet: witruimte samenvoegen, geciteerde regels (> ...) overslaan, hoogstens n tekens.
func snippet(s string, n int) string {
	var lines []string
	for _, l := range strings.Split(s, "\n") {
		t := strings.TrimSpace(l)
		if strings.HasPrefix(t, ">") {
			continue
		}
		lines = append(lines, t)
	}
	s = strings.Join(strings.FieldsFunc(strings.Join(lines, " "), unicode.IsSpace), " ")
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '�' {
			return -1
		}
		return r
	}, s)
	r := []rune(s)
	if len(r) > n {
		return strings.TrimSpace(string(r[:n-1])) + "…"
	}
	return s
}

// ParseSearch vertaalt de zoektaal naar IMAP SEARCH:
// from:, to: (To/Cc), cc:, subject:, has:attachment, is:unread/read/starred/flagged, before:YYYY-MM-DD (vóór die dag),
// after:YYYY-MM-DD (op of na die dag), vrije tekst → TEXT. Waarden met spaties tussen aanhalingstekens; een `-`
// ervoor negeert een term. Tijdzone loc voor de datums.
func ParseSearch(q string, loc *time.Location) (*imap.SearchCriteria, error) {
	crit := &imap.SearchCriteria{}
	q = strings.TrimSpace(q)
	if q == "" {
		return crit, nil
	}
	if len(q) > 500 {
		return nil, fmt.Errorf("%w: search too long", ErrInvalid)
	}
	toks, err := tokenize(q)
	if err != nil {
		return nil, err
	}
	if len(toks) > 20 {
		return nil, fmt.Errorf("%w: too many search terms", ErrInvalid)
	}
	for _, t := range toks {
		neg := false
		if strings.HasPrefix(t, "-") && len(t) > 1 {
			neg, t = true, t[1:]
		}
		key, val, hasKey := strings.Cut(t, ":")
		var c imap.SearchCriteria
		if !hasKey || val == "" {
			c.Text = []string{unquote(t)}
		} else {
			val = unquote(val)
			switch strings.ToLower(key) {
			case "from":
				c.Header = []imap.SearchCriteriaHeaderField{{Key: "From", Value: val}}
			case "to":
				c.Or = [][2]imap.SearchCriteria{{
					{Header: []imap.SearchCriteriaHeaderField{{Key: "To", Value: val}}},
					{Header: []imap.SearchCriteriaHeaderField{{Key: "Cc", Value: val}}},
				}}
			case "cc":
				c.Header = []imap.SearchCriteriaHeaderField{{Key: "Cc", Value: val}}
			case "subject":
				c.Header = []imap.SearchCriteriaHeaderField{{Key: "Subject", Value: val}}
			case "has":
				if !strings.EqualFold(val, "attachment") && !strings.EqualFold(val, "attachments") {
					return nil, fmt.Errorf("%w: unknown has:%s", ErrInvalid, truncate(val, 20))
				}
				c.Or = [][2]imap.SearchCriteria{{
					{Header: []imap.SearchCriteriaHeaderField{{Key: "Content-Type", Value: "multipart/mixed"}}},
					{Flag: []imap.Flag{imap.FlagHasAttachment}},
				}}
			case "is":
				switch strings.ToLower(val) {
				case "unread":
					c.NotFlag = []imap.Flag{imap.FlagSeen}
				case "read":
					c.Flag = []imap.Flag{imap.FlagSeen}
				case "starred", "flagged":
					c.Flag = []imap.Flag{imap.FlagFlagged}
				default:
					return nil, fmt.Errorf("%w: unknown is:%s", ErrInvalid, truncate(val, 20))
				}
			case "before", "after":
				d, err := time.ParseInLocation("2006-01-02", val, loc)
				if err != nil {
					return nil, fmt.Errorf("%w: %s: needs YYYY-MM-DD", ErrInvalid, key)
				}
				if strings.EqualFold(key, "before") {
					c.Before = d
				} else {
					c.Since = d
				}
			default:
				c.Text = []string{unquote(t)}
			}
		}
		if neg {
			crit.Not = append(crit.Not, c)
		} else {
			crit.And(&c)
		}
	}
	return crit, nil
}

func unquote(s string) string {
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		s = s[1 : len(s)-1]
	}
	return strings.ReplaceAll(s, `"`, "")
}

// tokenize splitst op spaties buiten aanhalingstekens; controletekens zijn niet toegestaan.
func tokenize(q string) ([]string, error) {
	var out []string
	var cur strings.Builder
	inQ := false
	for _, r := range q {
		if unicode.IsControl(r) {
			return nil, fmt.Errorf("%w: control character in search", ErrInvalid)
		}
		switch {
		case r == '"':
			inQ = !inQ
			cur.WriteRune(r)
		case unicode.IsSpace(r) && !inQ:
			if cur.Len() > 0 {
				out = append(out, cur.String())
				cur.Reset()
			}
		default:
			cur.WriteRune(r)
		}
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	return out, nil
}

// fetchOne haalt de samenvatting van één bericht (ErrNotFound als het er niet is).
func fetchOne(c *imapclient.Client, folder string, uid uint32) (*imapclient.FetchMessageBuffer, error) {
	bufs, err := c.Fetch(imap.UIDSetNum(imap.UID(uid)), summaryFetch()).Collect()
	if err != nil {
		return nil, err
	}
	for _, b := range bufs {
		if b.UID == imap.UID(uid) {
			return b, nil
		}
	}
	return nil, fmt.Errorf("%w: message %d in %s", ErrNotFound, uid, folder)
}

// fetchRaw haalt het volledige bericht (BODY.PEEK[]), hoogstens max bytes.
func fetchRaw(c *imapclient.Client, uid uint32, max int64) ([]byte, error) {
	sz, err := c.Fetch(imap.UIDSetNum(imap.UID(uid)), &imap.FetchOptions{UID: true, RFC822Size: true}).Collect()
	if err != nil {
		return nil, err
	}
	if len(sz) == 0 {
		return nil, fmt.Errorf("%w: message %d", ErrNotFound, uid)
	}
	if sz[0].RFC822Size > max {
		return nil, fmt.Errorf("%w: message is %d bytes (max %d)", ErrTooLarge, sz[0].RFC822Size, max)
	}
	sec := &imap.FetchItemBodySection{Peek: true}
	bufs, err := c.Fetch(imap.UIDSetNum(imap.UID(uid)), &imap.FetchOptions{UID: true, BodySection: []*imap.FetchItemBodySection{sec}}).Collect()
	if err != nil {
		return nil, err
	}
	if len(bufs) == 0 || len(bufs[0].BodySection) == 0 {
		return nil, fmt.Errorf("%w: message %d", ErrNotFound, uid)
	}
	return bufs[0].BodySection[0].Bytes, nil
}

// Message opent een bericht (zonder \Seen te zetten).
func (s *Service) Message(ctx context.Context, mailbox, folder string, uid uint32) (*Message, error) {
	if err := ValidateFolder(folder); err != nil {
		return nil, err
	}
	if uid == 0 {
		return nil, fmt.Errorf("%w: uid", ErrInvalid)
	}
	var msg *Message
	err := s.with(ctx, mailbox, func(c *imapclient.Client) error {
		if _, err := c.Select(folder, &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
			return err
		}
		b, err := fetchOne(c, folder, uid)
		if err != nil {
			return err
		}
		raw, err := fetchRaw(c, uid, MaxViewSize)
		if err != nil {
			return err
		}
		m := &Message{MessageSummary: toSummary(folder, b)}
		if err := parseBody(raw, m); err != nil {
			return keep(err)
		}
		src := m.Text
		if src == "" && m.HTML != "" {
			src = htmlToText(m.HTML)
		}
		m.Preview = snippet(src, previewLen)
		msg = m
		return nil
	})
	return msg, err
}

// AttachmentMeta beschrijft een gedownload deel.
type AttachmentMeta struct {
	Filename    string
	ContentType string
	Inline      bool
}

// Attachment streamt een deel (gedecodeerd) naar de writer die open(meta) geeft.
func (s *Service) Attachment(ctx context.Context, mailbox, folder string, uid uint32, part string, open func(AttachmentMeta) io.Writer) error {
	if err := ValidateFolder(folder); err != nil {
		return err
	}
	if uid == 0 {
		return fmt.Errorf("%w: uid", ErrInvalid)
	}
	path, err := ParsePart(part)
	if err != nil {
		return err
	}
	return s.with(ctx, mailbox, func(c *imapclient.Client) error {
		if _, err := c.Select(folder, &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
			return err
		}
		bufs, err := c.Fetch(imap.UIDSetNum(imap.UID(uid)), &imap.FetchOptions{UID: true, BodyStructure: &imap.FetchItemBodyStructure{Extended: true}}).Collect()
		if err != nil {
			return err
		}
		if len(bufs) == 0 || bufs[0].BodyStructure == nil {
			return fmt.Errorf("%w: message %d", ErrNotFound, uid)
		}
		var sp *imap.BodyStructureSinglePart
		bufs[0].BodyStructure.Walk(func(p []int, bs imap.BodyStructure) bool {
			if slices.Equal(p, path) {
				sp, _ = bs.(*imap.BodyStructureSinglePart)
			}
			return sp == nil
		})
		if sp == nil {
			return fmt.Errorf("%w: part %s", ErrNotFound, part)
		}
		meta := AttachmentMeta{Filename: cleanFilename(sp.Filename()), ContentType: cleanContentType(sp.MediaType())}
		if sp.Filename() == "" {
			meta.Filename = "part-" + part + extFor(meta.ContentType)
		}
		if d := sp.Disposition(); d == nil || !strings.EqualFold(d.Value, "attachment") {
			meta.Inline = true
		}
		sec := &imap.FetchItemBodySection{Part: path, Peek: true}
		cmd := c.Fetch(imap.UIDSetNum(imap.UID(uid)), &imap.FetchOptions{UID: true, BodySection: []*imap.FetchItemBodySection{sec}})
		defer cmd.Close()
		var w io.Writer
		for m := cmd.Next(); m != nil; m = cmd.Next() {
			for item := m.Next(); item != nil; item = m.Next() {
				bs, ok := item.(imapclient.FetchItemDataBodySection)
				if !ok || bs.Literal == nil || w != nil {
					continue
				}
				w = open(meta)
				if _, err := io.Copy(w, decodeReader(bs.Literal, strings.ToLower(sp.Encoding))); err != nil {
					return err // verbinding niet hergebruiken: de literal is half gelezen
				}
			}
		}
		if err := cmd.Close(); err != nil {
			return err
		}
		if w == nil {
			return fmt.Errorf("%w: part %s", ErrNotFound, part)
		}
		return nil
	})
}

func extFor(ct string) string {
	switch ct {
	case "text/plain":
		return ".txt"
	case "text/html":
		return ".html"
	case "message/rfc822":
		return ".eml"
	}
	if strings.HasPrefix(ct, "image/") {
		return "." + strings.TrimPrefix(ct, "image/")
	}
	return ".bin"
}

func uidsToIMAP(u []uint32) []imap.UID {
	out := make([]imap.UID, len(u))
	for i, x := range u {
		out[i] = imap.UID(x)
	}
	return out
}

func itoa(u uint32) string { return strconv.FormatUint(uint64(u), 10) }
