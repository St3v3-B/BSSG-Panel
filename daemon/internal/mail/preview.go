package mail

import (
	"bytes"
	"html"
	"io"
	"regexp"
	"strings"

	"github.com/emersion/go-message"
	"github.com/emersion/go-message/charset"
)

// Veilige voorvertoning van een bericht in quarantaine: alleen tekst, een vaste selectie kopregels en de namen van
// de bijlagen. HTML wordt nooit doorgegeven (alleen als tekst zonder tags als er geen text/plain is).

// PreviewHeader is één kopregel.
type PreviewHeader struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// PreviewAttachment is een bijlage (alleen metadata).
type PreviewAttachment struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	Size        int64  `json:"size"`
}

// Preview is het schema MailMessagePreview.
type Preview struct {
	Headers     []PreviewHeader     `json:"headers"`
	Text        string              `json:"text"`
	Truncated   bool                `json:"truncated"`
	FromHTML    bool                `json:"from_html"`
	Attachments []PreviewAttachment `json:"attachments"`
}

const (
	maxPreviewText  = 200 << 10
	maxPreviewParts = 200
)

var previewHeaders = []string{"From", "Sender", "Reply-To", "To", "Cc", "Subject", "Date", "Message-ID", "Return-Path", QuarantineHeader, "Authentication-Results", "X-Spam-Status", "Received"}

func charsetReader(cs string, r io.Reader) (io.Reader, error) { return charset.Reader(cs, r) }

func init() {
	// Zelfde als internal/webmail: charset-decodering voor go-message.
	message.CharsetReader = charset.Reader
}

// ParsePreview parseert een ruw bericht; truncated = het bericht zelf was al ingekort.
func ParsePreview(raw []byte, truncated bool) Preview {
	p := Preview{Headers: []PreviewHeader{}, Attachments: []PreviewAttachment{}, Truncated: truncated}
	e, err := message.Read(bytes.NewReader(raw))
	if e == nil {
		_ = err
		p.Text = clipText(strings.ToValidUTF8(string(raw), "?"), &p.Truncated)
		return p
	}
	received := 0
	for _, name := range previewHeaders {
		for _, v := range e.Header.Values(name) {
			if name == "Received" {
				if received >= 10 {
					break
				}
				received++
			}
			p.Headers = append(p.Headers, PreviewHeader{Name: name, Value: decodeHeader(v, 2000)})
		}
	}
	var texts, htmls []string
	parts := 0
	var walk func(e *message.Entity, depth int)
	walk = func(e *message.Entity, depth int) {
		if parts >= maxPreviewParts || depth > 10 {
			return
		}
		parts++
		mt, params, _ := e.Header.ContentType()
		if mt == "" {
			mt = "text/plain"
		}
		if mr := e.MultipartReader(); mr != nil {
			for {
				pe, err := mr.NextPart()
				if err != nil || pe == nil {
					return
				}
				walk(pe, depth+1)
			}
		}
		disp, dparams, _ := e.Header.ContentDisposition()
		filename := dparams["filename"]
		if filename == "" {
			filename = params["name"]
		}
		if filename != "" {
			filename = decodeHeader(filename, 200)
		}
		isAttachment := strings.EqualFold(disp, "attachment") || (filename != "" && !strings.HasPrefix(mt, "text/"))
		body, _ := io.ReadAll(io.LimitReader(e.Body, 8<<20))
		switch {
		case !isAttachment && mt == "text/plain":
			texts = append(texts, strings.ToValidUTF8(string(body), "?"))
		case !isAttachment && mt == "text/html":
			htmls = append(htmls, strings.ToValidUTF8(string(body), "?"))
		case mt == "message/rfc822" && !isAttachment:
			texts = append(texts, "[message/rfc822]\n"+strings.ToValidUTF8(string(body), "?"))
		default:
			if filename == "" {
				filename = "(" + mt + ")"
			}
			p.Attachments = append(p.Attachments, PreviewAttachment{Filename: filename, ContentType: mt, Size: int64(len(body))})
		}
	}
	walk(e, 0)
	if len(texts) > 0 {
		p.Text = strings.Join(texts, "\n\n")
	} else if len(htmls) > 0 {
		p.FromHTML = true
		p.Text = HTMLToText(strings.Join(htmls, "\n"))
	}
	p.Text = clipText(p.Text, &p.Truncated)
	return p
}

func clipText(s string, truncated *bool) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	if len(s) <= maxPreviewText {
		return s
	}
	*truncated = true
	cut := maxPreviewText
	for cut > 0 && (s[cut]&0xC0) == 0x80 {
		cut--
	}
	return s[:cut]
}

var (
	reHTMLDrop  = regexp.MustCompile(`(?is)<(script|style|head|title|template|noscript)\b.*?</(script|style|head|title|template|noscript)\s*>`)
	reHTMLCmt   = regexp.MustCompile(`(?s)<!--.*?-->`)
	reHTMLBlock = regexp.MustCompile(`(?i)<\s*(br|/p|/div|/tr|/h[1-6]|/table|/ul|/ol|hr)\b[^>]*>`)
	reHTMLLi    = regexp.MustCompile(`(?i)<\s*li\b[^>]*>`)
	reHTMLTag   = regexp.MustCompile(`(?s)<[^>]*>`)
	reSpaces    = regexp.MustCompile(`[ \t\f\v\x{00a0}]+`)
	reBlank     = regexp.MustCompile(`\n\s*\n\s*\n+`)
)

// HTMLToText maakt van HTML platte tekst (geen tags, geen scripts/stijlen, entiteiten gedecodeerd).
func HTMLToText(s string) string {
	s = reHTMLDrop.ReplaceAllString(s, "")
	s = reHTMLCmt.ReplaceAllString(s, "")
	s = reHTMLLi.ReplaceAllString(s, "\n• ")
	s = reHTMLBlock.ReplaceAllString(s, "\n")
	s = reHTMLTag.ReplaceAllString(s, "")
	s = html.UnescapeString(s)
	s = reSpaces.ReplaceAllString(s, " ")
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		lines[i] = strings.TrimSpace(l)
	}
	s = strings.Join(lines, "\n")
	s = reBlank.ReplaceAllString(s, "\n\n")
	return strings.TrimSpace(s)
}
