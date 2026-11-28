package webmail

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

// Folder is een IMAP-map.
type Folder struct {
	Name       string `json:"name"`
	Delimiter  string `json:"delimiter"`
	SpecialUse string `json:"special_use,omitempty"` // \Sent, \Drafts, \Trash, \Junk, \Archive, \All, \Flagged
	Subscribed bool   `json:"subscribed"`
	Unseen     uint32 `json:"unseen"`
	Total      uint32 `json:"total"`
}

var specialUses = []imap.MailboxAttr{
	imap.MailboxAttrDrafts, imap.MailboxAttrSent, imap.MailboxAttrArchive, imap.MailboxAttrJunk,
	imap.MailboxAttrTrash, imap.MailboxAttrAll, imap.MailboxAttrFlagged,
}

// fallbackUse: special-use op naam als de server geen SPECIAL-USE meldt.
var fallbackUse = map[string]imap.MailboxAttr{
	"drafts": imap.MailboxAttrDrafts, "concepten": imap.MailboxAttrDrafts,
	"sent": imap.MailboxAttrSent, "sent items": imap.MailboxAttrSent, "sent messages": imap.MailboxAttrSent, "verzonden": imap.MailboxAttrSent,
	"trash": imap.MailboxAttrTrash, "deleted items": imap.MailboxAttrTrash, "deleted messages": imap.MailboxAttrTrash, "prullenbak": imap.MailboxAttrTrash,
	"junk": imap.MailboxAttrJunk, "spam": imap.MailboxAttrJunk, "ongewenst": imap.MailboxAttrJunk,
	"archive": imap.MailboxAttrArchive, "archief": imap.MailboxAttrArchive,
}

var useOrder = map[string]int{`\Drafts`: 1, `\Sent`: 2, `\Archive`: 3, `\Junk`: 4, `\Trash`: 5, `\All`: 6, `\Flagged`: 7}

func specialUse(d *imap.ListData) string {
	for _, a := range d.Attrs {
		for _, su := range specialUses {
			if strings.EqualFold(string(a), string(su)) {
				return string(su)
			}
		}
	}
	return ""
}

// listFolders geeft alle selecteerbare mappen (zonder tellers als status=false).
func listFolders(c *imapclient.Client, status bool) ([]Folder, error) {
	caps := c.Caps()
	opts := &imap.ListOptions{}
	if caps.Has(imap.CapSpecialUse) || caps.Has(imap.CapIMAP4rev2) {
		opts.ReturnSpecialUse = true
	}
	if caps.Has(imap.CapListExtended) || caps.Has(imap.CapIMAP4rev2) {
		opts.ReturnSubscribed = true
	}
	listStatus := status && (caps.Has(imap.CapListStatus) || caps.Has(imap.CapIMAP4rev2))
	if listStatus {
		opts.ReturnStatus = &imap.StatusOptions{NumMessages: true, NumUnseen: true}
	}
	data, err := c.List("", "*", opts).Collect()
	if err != nil {
		return nil, err
	}
	var out []Folder
	used := map[string]bool{}
	for _, d := range data {
		skip := false
		sub := false
		for _, a := range d.Attrs {
			switch {
			case strings.EqualFold(string(a), string(imap.MailboxAttrNoSelect)), strings.EqualFold(string(a), string(imap.MailboxAttrNonExistent)):
				skip = true
			case strings.EqualFold(string(a), string(imap.MailboxAttrSubscribed)):
				sub = true
			}
		}
		if skip {
			continue
		}
		f := Folder{Name: d.Mailbox, SpecialUse: specialUse(d), Subscribed: sub || !opts.ReturnSubscribed}
		if strings.EqualFold(f.Name, "INBOX") {
			f.Name = "INBOX"
			f.SpecialUse = ""
		}
		if d.Delim != 0 {
			f.Delimiter = string(d.Delim)
		}
		if d.Status != nil {
			if d.Status.NumMessages != nil {
				f.Total = *d.Status.NumMessages
			}
			if d.Status.NumUnseen != nil {
				f.Unseen = *d.Status.NumUnseen
			}
		}
		if f.SpecialUse != "" {
			used[f.SpecialUse] = true
		}
		out = append(out, f)
	}
	// Op naam aanvullen voor wat de server niet meldde.
	for i := range out {
		if out[i].SpecialUse != "" || out[i].Name == "INBOX" {
			continue
		}
		if su, ok := fallbackUse[strings.ToLower(out[i].Name)]; ok && !used[string(su)] {
			out[i].SpecialUse = string(su)
			used[string(su)] = true
		}
	}
	if status && !listStatus {
		for i := range out {
			st, err := c.Status(out[i].Name, &imap.StatusOptions{NumMessages: true, NumUnseen: true}).Wait()
			if err != nil {
				continue
			}
			if st.NumMessages != nil {
				out[i].Total = *st.NumMessages
			}
			if st.NumUnseen != nil {
				out[i].Unseen = *st.NumUnseen
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		ri, rj := rank(out[i]), rank(out[j])
		if ri != rj {
			return ri < rj
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

func rank(f Folder) int {
	if f.Name == "INBOX" {
		return 0
	}
	if r, ok := useOrder[f.SpecialUse]; ok {
		return r
	}
	return 100
}

// findSpecial zoekt de map met een special-use; create=true maakt defName aan als er geen is.
func findSpecial(c *imapclient.Client, use imap.MailboxAttr, defName string, create bool) (string, error) {
	fs, err := listFolders(c, false)
	if err != nil {
		return "", err
	}
	for _, f := range fs {
		if f.SpecialUse == string(use) {
			return f.Name, nil
		}
	}
	if !create {
		return "", fmt.Errorf("%w: no %s folder", ErrNotFound, use)
	}
	var opts *imap.CreateOptions
	if c.Caps().Has(imap.CapCreateSpecialUse) {
		opts = &imap.CreateOptions{SpecialUse: []imap.MailboxAttr{use}}
	}
	if err := c.Create(defName, opts).Wait(); err != nil {
		var ie *imap.Error
		if !errors.As(err, &ie) || ie.Code != imap.ResponseCodeAlreadyExists {
			return "", err
		}
	}
	_ = c.Subscribe(defName).Wait()
	return defName, nil
}

// Folders geeft de mappen met ongelezen/totaal.
func (s *Service) Folders(ctx context.Context, mailbox string) ([]Folder, error) {
	var out []Folder
	err := s.with(ctx, mailbox, func(c *imapclient.Client) error {
		var err error
		out, err = listFolders(c, true)
		return err
	})
	if out == nil {
		out = []Folder{}
	}
	return out, err
}

func isInbox(name string) bool { return strings.EqualFold(name, "INBOX") }

// CreateFolder maakt een map (en abonneert erop).
func (s *Service) CreateFolder(ctx context.Context, mailbox, name string) error {
	if err := ValidateFolder(name); err != nil {
		return err
	}
	if isInbox(name) {
		return fmt.Errorf("%w: INBOX already exists", ErrInvalid)
	}
	return s.with(ctx, mailbox, func(c *imapclient.Client) error {
		if err := c.Create(name, nil).Wait(); err != nil {
			return err
		}
		return c.Subscribe(name).Wait()
	})
}

// DeleteFolder verwijdert een map (niet INBOX).
func (s *Service) DeleteFolder(ctx context.Context, mailbox, name string) error {
	if err := ValidateFolder(name); err != nil {
		return err
	}
	if isInbox(name) {
		return fmt.Errorf("%w: INBOX cannot be deleted", ErrInvalid)
	}
	return s.with(ctx, mailbox, func(c *imapclient.Client) error {
		_ = c.Unsubscribe(name).Wait()
		return c.Delete(name).Wait()
	})
}

// RenameFolder hernoemt een map (niet INBOX).
func (s *Service) RenameFolder(ctx context.Context, mailbox, name, newName string) error {
	if err := ValidateFolder(name); err != nil {
		return err
	}
	if err := ValidateFolder(newName); err != nil {
		return err
	}
	if isInbox(name) || isInbox(newName) {
		return fmt.Errorf("%w: INBOX cannot be renamed", ErrInvalid)
	}
	return s.with(ctx, mailbox, func(c *imapclient.Client) error {
		if err := c.Rename(name, newName, nil).Wait(); err != nil {
			return err
		}
		_ = c.Unsubscribe(name).Wait()
		return c.Subscribe(newName).Wait()
	})
}
