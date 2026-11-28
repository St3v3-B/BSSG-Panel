package webmail

import (
	"bytes"
	"encoding/base64"
	"errors"
	"html"
	"io"
	"mime"
	"mime/quotedprintable"
	"regexp"
	"strings"

	"github.com/emersion/go-message"
	"github.com/emersion/go-message/charset"
	"github.com/emersion/go-message/mail"
)

func init() {
	// Charset-decodering voor go-message (ook voor het parsen van berichten).
	message.CharsetReader = charset.Reader
}

// Attachment is een bijlage of inline deel van een bericht.
type Attachment struct {
	Part        string `json:"part"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	Size        int64  `json:"size"`
	ContentID   string `json:"content_id,omitempty"`
	Inline      bool   `json:"inline"`
}

// MessageHeaders zijn de headers die de UI nodig heeft.
type MessageHeaders struct {
	AuthResults         string `json:"auth_results,omitempty"`
	ListUnsubscribe     string `json:"list_unsubscribe,omitempty"`
	ListUnsubscribePost string `json:"list_unsubscribe_post,omitempty"`
	ReplyTo             []Addr `json:"reply_to,omitempty"`
}

// Message is een geopend bericht. HTML is ruw (opschonen doet de browser).
type Message struct {
	MessageSummary
	HTML        string         `json:"html,omitempty"`
	Text        string         `json:"text,omitempty"`
	Attachments []Attachment   `json:"attachments"`
	Headers     MessageHeaders `json:"headers"`
}

const maxBodyText = 8 << 20

// parseBody leest het ruwe bericht en vult HTML, Text, Attachments en Headers. Part-ids volgen de
// IMAP-sectienummering (zelfde als BODYSTRUCTURE), zodat GET /attachment ze direct kan ophalen.
func parseBody(raw []byte, m *Message) error {
	m.Attachments = []Attachment{}
	e, err := message.Read(bytes.NewReader(raw))
	if err != nil && e == nil {
		return err
	}
	mh := mail.Header{Header: e.Header}
	if v := e.Header.Get("Authentication-Results"); v != "" {
		m.Headers.AuthResults = oneLine(v, 4000)
	}
	if v := e.Header.Get("List-Unsubscribe"); v != "" {
		m.Headers.ListUnsubscribe = oneLine(v, 2000)
	}
	if v := e.Header.Get("List-Unsubscribe-Post"); v != "" {
		m.Headers.ListUnsubscribePost = oneLine(v, 200)
	}
	if l, err := mh.AddressList("Reply-To"); err == nil {
		for _, a := range l {
			m.Headers.ReplyTo = append(m.Headers.ReplyTo, Addr{Name: oneLine(a.Name, 200), Address: a.Address})
		}
	}
	var texts, htmls []string
	var walk func(e *message.Entity, path []int, related bool) error
	walk = func(e *message.Entity, path []int, related bool) error {
		mt, params, _ := e.Header.ContentType()
		if mt == "" {
			mt = "text/plain"
		}
		if mr := e.MultipartReader(); mr != nil {
			rel := mt == "multipart/related"
			alt := mt == "multipart/alternative"
			i := 0
			var altText, altHTML []string
			for {
				p, err := mr.NextPart()
				if errors.Is(err, io.EOF) {
					break
				}
				if err != nil && p == nil {
					// Kapotte multipart: stoppen met wat we hebben.
					break
				}
				i++
				if alt {
					// Bij alternative telt het laatste (rijkste) deel per soort.
					st, sh := len(texts), len(htmls)
					if err := walk(p, append(append([]int(nil), path...), i), rel || related); err != nil {
						return err
					}
					if len(texts) > st {
						altText = texts[st:]
						texts = texts[:st]
					}
					if len(htmls) > sh {
						altHTML = htmls[sh:]
						htmls = htmls[:sh]
					}
					continue
				}
				if err := walk(p, append(append([]int(nil), path...), i), rel || related); err != nil {
					return err
				}
			}
			texts = append(texts, altText...)
			htmls = append(htmls, altHTML...)
			return nil
		}
		if len(path) == 0 {
			path = []int{1}
		}
		ah := mail.AttachmentHeader{Header: e.Header}
		disp, _, _ := e.Header.ContentDisposition()
		disp = strings.ToLower(disp)
		fn, _ := ah.Filename()
		if fn == "" {
			if n := params["name"]; n != "" {
				fn, _ = (&mime.WordDecoder{CharsetReader: charset.Reader}).DecodeHeader(n)
			}
		}
		cid := strings.Trim(strings.TrimSpace(e.Header.Get("Content-Id")), "<>")
		isText := mt == "text/plain" || mt == "text/html"
		if isText && disp != "attachment" && fn == "" {
			b, err := io.ReadAll(io.LimitReader(e.Body, maxBodyText))
			if err != nil && len(b) == 0 {
				return nil
			}
			s := strings.ToValidUTF8(string(b), "�")
			if mt == "text/html" {
				htmls = append(htmls, s)
			} else {
				texts = append(texts, s)
			}
			return nil
		}
		n, _ := io.Copy(io.Discard, e.Body)
		a := Attachment{
			Part: partString(path), Filename: cleanFilename(fn), ContentType: cleanContentType(mt), Size: n,
			Inline: disp != "attachment" && (cid != "" || disp == "inline"),
		}
		if fn == "" {
			a.Filename = "part-" + a.Part + extFor(a.ContentType)
		}
		if cid != "" && contentRe.MatchString(cid) {
			a.ContentID = cid
		}
		m.Attachments = append(m.Attachments, a)
		return nil
	}
	if err := walk(e, nil, false); err != nil {
		return err
	}
	m.Text = strings.Join(texts, "\n\n")
	m.HTML = strings.Join(htmls, "\n<hr>\n")
	return nil
}

// decodeReader decodeert de transfer-encoding.
func decodeReader(r io.Reader, enc string) io.Reader {
	switch enc {
	case "base64":
		return base64.NewDecoder(base64.StdEncoding, &b64Filter{r: r})
	case "quoted-printable":
		return quotedprintable.NewReader(r)
	}
	return r
}

// b64Filter haalt witruimte en andere tekens buiten het base64-alfabet weg.
type b64Filter struct{ r io.Reader }

func (f *b64Filter) Read(p []byte) (int, error) {
	for {
		n, err := f.r.Read(p)
		j := 0
		for _, c := range p[:n] {
			if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/' || c == '=' {
				p[j] = c
				j++
			}
		}
		if j > 0 || err != nil {
			return j, err
		}
	}
}

// decodePartial decodeert een afgekapt stuk (preview): base64 tot een veelvoud van 4, QP tot de eerste fout.
func decodePartial(b []byte, enc string) []byte {
	switch enc {
	case "base64":
		clean := make([]byte, 0, len(b))
		for _, c := range b {
			if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/' || c == '=' {
				clean = append(clean, c)
			}
		}
		clean = clean[:len(clean)/4*4]
		out := make([]byte, base64.StdEncoding.DecodedLen(len(clean)))
		n, _ := base64.StdEncoding.Decode(out, clean)
		return out[:n]
	case "quoted-printable":
		out, _ := io.ReadAll(quotedprintable.NewReader(bytes.NewReader(b)))
		return out
	}
	return b
}

// toUTF8 zet bytes in charset cs om naar UTF-8 (onbekend: ongeldige bytes vervangen).
func toUTF8(b []byte, cs string) string {
	cs = strings.ToLower(strings.TrimSpace(cs))
	if cs != "" && cs != "utf-8" && cs != "us-ascii" && cs != "utf8" {
		if r, err := charset.Reader(cs, bytes.NewReader(b)); err == nil {
			if out, err := io.ReadAll(r); err == nil || len(out) > 0 {
				b = out
			}
		}
	}
	return strings.ToValidUTF8(string(b), "")
}

var (
	reDropBlock = regexp.MustCompile(`(?is)<(style|script|head|title)\b[^>]*>.*?</(style|script|head|title)\s*>`)
	reComment   = regexp.MustCompile(`(?s)<!--.*?-->`)
	reBlock     = regexp.MustCompile(`(?i)<\s*(br|/p|/div|/tr|/li|/h[1-6]|/blockquote|hr)\b[^>]*>`)
	reBQ        = regexp.MustCompile(`(?is)<blockquote\b[^>]*>.*?</blockquote\s*>`)
	reTag       = regexp.MustCompile(`(?s)<[^>]*>`)
)

// htmlToText maakt platte tekst van HTML (voor preview en tekstversie); geen sanitizer.
func htmlToText(s string) string {
	s = reComment.ReplaceAllString(s, "")
	s = reDropBlock.ReplaceAllString(s, "")
	s = reBQ.ReplaceAllString(s, "\n")
	s = reBlock.ReplaceAllString(s, "\n")
	s = reTag.ReplaceAllString(s, "")
	s = html.UnescapeString(s)
	s = strings.ReplaceAll(s, " ", " ")
	lines := strings.Split(s, "\n")
	out := lines[:0]
	blank := 0
	for _, l := range lines {
		l = strings.TrimRight(strings.Join(strings.Fields(l), " "), " ")
		if l == "" {
			blank++
			if blank > 1 {
				continue
			}
		} else {
			blank = 0
		}
		out = append(out, l)
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}
