package webmail

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

// SetFlags voegt vlaggen toe en haalt ze weg.
func (s *Service) SetFlags(ctx context.Context, mailbox, folder string, uids []uint32, add, remove []string) error {
	if err := ValidateFolder(folder); err != nil {
		return err
	}
	if err := ValidateUIDs(uids); err != nil {
		return err
	}
	af, err := ParseFlags(add)
	if err != nil {
		return err
	}
	rf, err := ParseFlags(remove)
	if err != nil {
		return err
	}
	if len(af) == 0 && len(rf) == 0 {
		return fmt.Errorf("%w: add or remove is required", ErrInvalid)
	}
	return s.with(ctx, mailbox, func(c *imapclient.Client) error {
		if _, err := c.Select(folder, nil).Wait(); err != nil {
			return err
		}
		set := uidSet(uids)
		if len(af) > 0 {
			if err := c.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: af}, nil).Close(); err != nil {
				return err
			}
		}
		if len(rf) > 0 {
			if err := c.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsDel, Silent: true, Flags: rf}, nil).Close(); err != nil {
				return err
			}
		}
		return nil
	})
}

// Move verplaatst berichten naar een andere map.
func (s *Service) Move(ctx context.Context, mailbox, folder string, uids []uint32, to string) error {
	if err := ValidateFolder(folder); err != nil {
		return err
	}
	if err := ValidateFolder(to); err != nil {
		return err
	}
	if err := ValidateUIDs(uids); err != nil {
		return err
	}
	if folder == to {
		return nil
	}
	return s.with(ctx, mailbox, func(c *imapclient.Client) error {
		if _, err := c.Select(folder, nil).Wait(); err != nil {
			return err
		}
		_, err := c.Move(uidSet(uids), to).Wait()
		return err
	})
}

// Delete verplaatst berichten naar \Trash; in de prullenbak zelf (of als er geen is) worden ze definitief verwijderd.
func (s *Service) Delete(ctx context.Context, mailbox, folder string, uids []uint32) error {
	if err := ValidateFolder(folder); err != nil {
		return err
	}
	if err := ValidateUIDs(uids); err != nil {
		return err
	}
	return s.with(ctx, mailbox, func(c *imapclient.Client) error {
		trash, err := findSpecial(c, imap.MailboxAttrTrash, "Trash", true)
		if err != nil {
			return err
		}
		if _, err := c.Select(folder, nil).Wait(); err != nil {
			return err
		}
		if strings.EqualFold(trash, folder) {
			return expungeUIDs(c, uids)
		}
		_, err = c.Move(uidSet(uids), trash).Wait()
		return err
	})
}

// Learn leert Rspamd de berichten als spam of ham (`rspamc learn_spam|learn_ham`, bericht op stdin). Verplaatsen
// doet het panel apart (move). Berichten groter dan 20 MB worden overgeslagen.
func (s *Service) Learn(ctx context.Context, mailbox, folder string, uids []uint32, as string) error {
	if err := ValidateFolder(folder); err != nil {
		return err
	}
	if err := ValidateUIDs(uids); err != nil {
		return err
	}
	if len(uids) > 100 {
		return fmt.Errorf("%w: at most 100 messages per learn", ErrInvalid)
	}
	var cmd string
	switch as {
	case "spam":
		cmd = "learn_spam"
	case "ham":
		cmd = "learn_ham"
	default:
		return fmt.Errorf("%w: as must be spam or ham", ErrInvalid)
	}
	if s.exec == nil {
		return ErrNotRunning
	}
	return s.with(ctx, mailbox, func(c *imapclient.Client) error {
		if _, err := c.Select(folder, &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
			return err
		}
		for _, u := range uids {
			raw, err := fetchRaw(c, u, 20<<20)
			if err != nil {
				if isPlainErr(err) || isNotFoundOrLarge(err) {
					continue
				}
				return err
			}
			out, err := s.exec.Rspamc(ctx, bytes.NewReader(raw), cmd)
			if err != nil && !strings.Contains(strings.ToLower(err.Error()+out), "already learned") {
				return keep(err)
			}
		}
		return nil
	})
}

func isNotFoundOrLarge(err error) bool {
	return errors.Is(err, ErrNotFound) || errors.Is(err, ErrTooLarge)
}
