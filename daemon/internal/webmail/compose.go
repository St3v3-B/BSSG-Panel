package webmail

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/smtp"
	"net/textproto"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message"
	"github.com/emersion/go-message/mail"
)

// MaxMessageSize is de grootste uitgaande mail (opgebouwde MIME, incl. bijlagen).
const MaxMessageSize = 25 << 20

// MaxRecipients per bericht (to + cc + bcc).
const MaxRecipients = 100

// OutAttachment is een bijlage van een uitgaand bericht.
type OutAttachment struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	DataBase64  string `json:"data_base64"`
	// ContentID: inline afbeelding waarnaar de HTML met cid: verwijst.
	ContentID string `json:"content_id,omitempty"`
}

// AddrIn is een adres als string ("a@b") of {name, address}.
type AddrIn Addr

// UnmarshalJSON accepteert beide vormen.
func (a *AddrIn) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		*a = AddrIn{Address: s}
		return nil
	}
	var v Addr
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	*a = AddrIn(v)
	return nil
}

// Outgoing is een te versturen bericht of concept.
type Outgoing struct {
	Mailbox     string          `json:"mailbox"`
	From        AddrIn          `json:"from"`
	To          []AddrIn        `json:"to"`
	Cc          []AddrIn        `json:"cc"`
	Bcc         []AddrIn        `json:"bcc"`
	Subject     string          `json:"subject"`
	HTML        string          `json:"html"`
	Text        string          `json:"text"`
	InReplyTo   string          `json:"in_reply_to,omitempty"`
	References  []string        `json:"references"`
	Attachments []OutAttachment `json:"attachments"`
	SaveSent    *bool           `json:"save_sent,omitempty"`
	ReplaceUID  uint32          `json:"replace_uid,omitempty"`
}

type builtMsg struct {
	raw        []byte
	messageID  string
	recipients []string
}

func (o *Outgoing) validate(draft bool) error {
	if o.From.Address == "" {
		o.From.Address = o.Mailbox
	}
	o.From.Address = strings.TrimSpace(o.From.Address)
	if err := ValidateAddress(o.From.Address); err != nil {
		return err
	}
	n := 0
	for _, l := range [][]AddrIn{o.To, o.Cc, o.Bcc} {
		for i := range l {
			l[i].Address = strings.TrimSpace(l[i].Address)
			if err := ValidateAddress(l[i].Address); err != nil {
				return err
			}
			n++
		}
	}
	if n > MaxRecipients {
		return fmt.Errorf("%w: at most %d recipients", ErrInvalid, MaxRecipients)
	}
	if n == 0 && !draft {
		return fmt.Errorf("%w: no recipients", ErrInvalid)
	}
	if len(o.Subject) > 998 {
		return fmt.Errorf("%w: subject too long", ErrInvalid)
	}
	if o.InReplyTo != "" {
		o.InReplyTo = strings.Trim(strings.TrimSpace(o.InReplyTo), "<>")
		if err := ValidateMsgIDs([]string{o.InReplyTo}); err != nil {
			return err
		}
	}
	for i, r := range o.References {
		o.References[i] = strings.Trim(strings.TrimSpace(r), "<>")
	}
	if err := ValidateMsgIDs(o.References); err != nil {
		return err
	}
	if len(o.Attachments) > 100 {
		return fmt.Errorf("%w: too many attachments", ErrInvalid)
	}
	return nil
}

func mailAddrs(l []AddrIn) []*mail.Address {
	out := make([]*mail.Address, 0, len(l))
	for _, a := range l {
		out = append(out, &mail.Address{Name: oneLine(a.Name, 200), Address: a.Address})
	}
	return out
}

type mimeNode struct {
	h    message.Header
	body []byte
	kids []*mimeNode
}

func leaf(ct string, params map[string]string, enc string, body []byte) *mimeNode {
	n := &mimeNode{body: body}
	n.h.SetContentType(ct, params)
	n.h.Set("Content-Transfer-Encoding", enc)
	return n
}

func multi(sub string, kids ...*mimeNode) *mimeNode {
	if len(kids) == 1 {
		return kids[0]
	}
	n := &mimeNode{kids: kids}
	n.h.SetContentType("multipart/"+sub, nil)
	return n
}

func writeNode(w *message.Writer, n *mimeNode) error {
	if len(n.kids) == 0 {
		if _, err := w.Write(n.body); err != nil {
			return err
		}
		return w.Close()
	}
	for _, k := range n.kids {
		pw, err := w.CreatePart(k.h)
		if err != nil {
			return err
		}
		if err := writeNode(pw, k); err != nil {
			return err
		}
	}
	return w.Close()
}

// build maakt de MIME-tekst: multipart/mixed(alternative(text, related(html, inline…)), bijlagen…), met
// Message-ID op host, Date, In-Reply-To/References en RFC 2047-gecodeerde headers. Bcc staat er alleen in bij een
// concept (zodat het concept volledig terugkomt), nooit in een verstuurd bericht.
func (o *Outgoing) build(host string, draft bool, now time.Time) (*builtMsg, error) {
	var h mail.Header
	h.SetDate(now)
	if err := h.GenerateMessageIDWithHostname(host); err != nil {
		return nil, err
	}
	id, _ := h.MessageID()
	h.SetAddressList("From", []*mail.Address{{Name: oneLine(o.From.Name, 200), Address: o.From.Address}})
	if len(o.To) > 0 {
		h.SetAddressList("To", mailAddrs(o.To))
	}
	if len(o.Cc) > 0 {
		h.SetAddressList("Cc", mailAddrs(o.Cc))
	}
	if draft && len(o.Bcc) > 0 {
		h.SetAddressList("Bcc", mailAddrs(o.Bcc))
	}
	h.SetSubject(oneLine(o.Subject, 998))
	if o.InReplyTo != "" {
		h.SetMsgIDList("In-Reply-To", []string{o.InReplyTo})
	}
	refs := o.References
	if o.InReplyTo != "" && (len(refs) == 0 || refs[len(refs)-1] != o.InReplyTo) {
		refs = append(append([]string(nil), refs...), o.InReplyTo)
	}
	if len(refs) > 0 {
		h.SetMsgIDList("References", refs)
	}
	h.Set("MIME-Version", "1.0")

	text := o.Text
	if text == "" && o.HTML != "" {
		text = htmlToText(o.HTML)
	}
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\n", "\r\n")
	utf8 := map[string]string{"charset": "utf-8"}
	body := leaf("text/plain", utf8, "quoted-printable", []byte(text))
	size := len(text) + len(o.HTML)
	var inline, attach []*mimeNode
	for _, a := range o.Attachments {
		data, err := base64.StdEncoding.DecodeString(a.DataBase64)
		if err != nil {
			return nil, fmt.Errorf("%w: attachment %q is not valid base64", ErrInvalid, truncate(a.Filename, 80))
		}
		size += len(data) * 4 / 3
		if size > MaxMessageSize {
			return nil, fmt.Errorf("%w: message larger than %d MB", ErrTooLarge, MaxMessageSize>>20)
		}
		fn := cleanFilename(a.Filename)
		n := leaf(cleanContentType(a.ContentType), nil, "base64", data)
		cid := strings.Trim(strings.TrimSpace(a.ContentID), "<>")
		if cid != "" && o.HTML != "" {
			if !contentRe.MatchString(cid) {
				return nil, fmt.Errorf("%w: invalid content_id", ErrInvalid)
			}
			n.h.Set("Content-Id", "<"+cid+">")
			n.h.SetContentDisposition("inline", map[string]string{"filename": fn})
			inline = append(inline, n)
			continue
		}
		n.h.SetContentDisposition("attachment", map[string]string{"filename": fn})
		attach = append(attach, n)
	}
	if size > MaxMessageSize {
		return nil, fmt.Errorf("%w: message larger than %d MB", ErrTooLarge, MaxMessageSize>>20)
	}
	if o.HTML != "" {
		html := strings.ReplaceAll(strings.ReplaceAll(o.HTML, "\r\n", "\n"), "\n", "\r\n")
		hn := multi("related", append([]*mimeNode{leaf("text/html", utf8, "quoted-printable", []byte(html))}, inline...)...)
		body = multi("alternative", body, hn)
	}
	root := multi("mixed", append([]*mimeNode{body}, attach...)...)
	// Contentheaders van de wortel in de berichtheader.
	fields := root.h.Fields()
	for fields.Next() {
		h.Set(fields.Key(), fields.Value())
	}
	var buf bytes.Buffer
	w, err := message.CreateWriter(&buf, h.Header)
	if err != nil {
		return nil, err
	}
	if err := writeNode(w, root); err != nil {
		return nil, err
	}
	if buf.Len() > MaxMessageSize+1<<20 {
		return nil, fmt.Errorf("%w: message larger than %d MB", ErrTooLarge, MaxMessageSize>>20)
	}
	var rcpt []string
	seen := map[string]bool{}
	for _, l := range [][]AddrIn{o.To, o.Cc, o.Bcc} {
		for _, a := range l {
			k := strings.ToLower(a.Address)
			if !seen[k] {
				seen[k] = true
				rcpt = append(rcpt, a.Address)
			}
		}
	}
	return &builtMsg{raw: buf.Bytes(), messageID: id, recipients: rcpt}, nil
}

// SendResult is het antwoord van Send.
type SendResult struct {
	MessageID string `json:"message_id"`
	// SavedSent: false als het bericht verstuurd is maar de kopie in Verzonden mislukte.
	SavedSent bool   `json:"saved_sent"`
	Warning   string `json:"warning,omitempty"`
}

// Send verstuurt via submission (master-login, STARTTLS) en zet daarna een kopie in de \Sent-map.
func (s *Service) Send(ctx context.Context, o Outgoing) (*SendResult, error) {
	if err := ValidateMailbox(o.Mailbox); err != nil {
		return nil, err
	}
	if err := o.validate(false); err != nil {
		return nil, err
	}
	host, user, pass, err := s.creds(o.Mailbox)
	if err != nil {
		return nil, err
	}
	m, err := o.build(host, false, time.Now())
	if err != nil {
		return nil, err
	}
	if err := s.submit(ctx, host, user, pass, o.From.Address, m); err != nil {
		return nil, err
	}
	res := &SendResult{MessageID: m.messageID}
	if o.SaveSent != nil && !*o.SaveSent {
		return res, nil
	}
	err = s.with(ctx, o.Mailbox, func(c *imapclient.Client) error {
		folder, err := findSpecial(c, imap.MailboxAttrSent, "Sent", true)
		if err != nil {
			return err
		}
		_, err = appendMsg(c, folder, m.raw, []imap.Flag{imap.FlagSeen})
		return err
	})
	if err != nil {
		res.Warning = "sent, but saving to the Sent folder failed: " + shortErr(err)
		s.log.Warn("webmail: kopie in Sent mislukt", "mailbox", o.Mailbox, "err", err)
		return res, nil
	}
	res.SavedSent = true
	return res, nil
}

func appendMsg(c *imapclient.Client, folder string, raw []byte, flags []imap.Flag) (*imap.AppendData, error) {
	cmd := c.Append(folder, int64(len(raw)), &imap.AppendOptions{Flags: flags, Time: time.Now()})
	if _, err := cmd.Write(raw); err != nil {
		return nil, err
	}
	if err := cmd.Close(); err != nil {
		return nil, err
	}
	return cmd.Wait()
}

// SaveDraft zet het bericht in de \Drafts-map en verwijdert (bij ReplaceUID) het vorige concept. Geeft de UID.
func (s *Service) SaveDraft(ctx context.Context, o Outgoing) (uint32, error) {
	if err := ValidateMailbox(o.Mailbox); err != nil {
		return 0, err
	}
	if err := o.validate(true); err != nil {
		return 0, err
	}
	host, _, _, err := s.creds(o.Mailbox)
	if err != nil {
		return 0, err
	}
	m, err := o.build(host, true, time.Now())
	if err != nil {
		return 0, err
	}
	var uid uint32
	err = s.with(ctx, o.Mailbox, func(c *imapclient.Client) error {
		folder, err := findSpecial(c, imap.MailboxAttrDrafts, "Drafts", true)
		if err != nil {
			return err
		}
		ad, err := appendMsg(c, folder, m.raw, []imap.Flag{imap.FlagDraft, imap.FlagSeen})
		if err != nil {
			return err
		}
		if _, err := c.Select(folder, nil).Wait(); err != nil {
			return err
		}
		uid = uint32(ad.UID)
		if uid == 0 {
			// Geen UIDPLUS: zoeken op Message-ID.
			sd, err := c.UIDSearch(&imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "Message-Id", Value: m.messageID}}}, nil).Wait()
			if err != nil {
				return err
			}
			for _, u := range sd.AllUIDs() {
				uid = max(uid, uint32(u))
			}
		}
		if o.ReplaceUID != 0 && o.ReplaceUID != uid {
			return expungeUIDs(c, []uint32{o.ReplaceUID})
		}
		return nil
	})
	return uid, err
}

// expungeUIDs verwijdert uids definitief uit de geselecteerde map.
func expungeUIDs(c *imapclient.Client, uids []uint32) error {
	set := uidSet(uids)
	if err := c.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
		return err
	}
	if c.Caps().Has(imap.CapUIDPlus) || c.Caps().Has(imap.CapIMAP4rev2) {
		return c.UIDExpunge(set).Close()
	}
	return c.Expunge().Close()
}

// submit verstuurt via SMTP-submission: STARTTLS verplicht, AUTH PLAIN als <adres>*panel-webmail.
func (s *Service) submit(ctx context.Context, host, user, pass, from string, m *builtMsg) error {
	d := net.Dialer{Timeout: s.cfg.DialTimeout}
	nc, err := d.DialContext(ctx, "tcp", s.cfg.SubmissionAddr)
	if err != nil {
		return fmt.Errorf("%w: submission: %v", ErrNotRunning, err)
	}
	deadline := time.Now().Add(2 * time.Minute)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	_ = nc.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { _ = nc.Close() })
	defer stop()
	c, err := smtp.NewClient(nc, host)
	if err != nil {
		nc.Close()
		return smtpErr(err)
	}
	defer c.Close()
	if err := c.Hello(host); err != nil {
		return smtpErr(err)
	}
	if ok, _ := c.Extension("STARTTLS"); !ok {
		return &SMTPError{Msg: "server does not offer STARTTLS"}
	}
	if err := c.StartTLS(s.tlsConfig(host)); err != nil {
		return smtpErr(err)
	}
	if err := c.Auth(smtp.PlainAuth("", user, pass, host)); err != nil {
		var te *textproto.Error
		if errors.As(err, &te) && (te.Code == 535 || te.Code == 534) {
			return ErrAuth
		}
		return smtpErr(err)
	}
	if err := c.Mail(from); err != nil {
		return smtpErr(err)
	}
	for _, r := range m.recipients {
		if err := c.Rcpt(r); err != nil {
			return smtpErr(err)
		}
	}
	w, err := c.Data()
	if err != nil {
		return smtpErr(err)
	}
	if _, err := io.Copy(w, bytes.NewReader(m.raw)); err != nil {
		return smtpErr(err)
	}
	if err := w.Close(); err != nil {
		return smtpErr(err)
	}
	_ = c.Quit()
	return nil
}

func smtpErr(err error) error {
	var te *textproto.Error
	if errors.As(err, &te) {
		return &SMTPError{Msg: fmt.Sprintf("%d %s", te.Code, truncate(oneLine(te.Msg, 300), 300))}
	}
	return &SMTPError{Msg: shortErr(err)}
}
