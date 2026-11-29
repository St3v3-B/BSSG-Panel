package mail

// Distributielijsten (alleen leden mogen posten: map lists.map voor Rspamd) en gedeelde mailboxen (Dovecot-ACL),
// plus de mappenlijst van een mailbox (voor herstel van één map). Alles via `docker exec`, argv zonder shell.

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"unicode/utf8"
)

// ListsMap is de Rspamd-map met de lijsten waarop alleen leden mogen posten (panel-lists.lua).
const ListsMap = "lists.map"

// MaxListMembers / MaxLists: bovengrenzen (openapi).
const (
	MaxListMembers = 500
	MaxLists       = 100000
	MaxACLMembers  = 200
)

// MailList is een lijst met "alleen leden".
type MailList struct {
	Address string   `json:"address"`
	Members []string `json:"members"`
}

// RenderListsMap maakt de inhoud van lists.map: per lijst `<lijst>` en per lid `<lijst>:<lid>` (Rspamd set-map).
func RenderListsMap(lists []MailList) (string, error) {
	if len(lists) > MaxLists {
		return "", fmt.Errorf("%w: too many lists", ErrInvalid)
	}
	keys := map[string]bool{}
	for _, l := range lists {
		a := lower(l.Address)
		if !ValidAddress(a) || len(l.Members) > MaxListMembers {
			return "", fmt.Errorf("%w: list %q", ErrInvalid, l.Address)
		}
		keys[a] = true
		for _, m := range l.Members {
			m = lower(m)
			if !ValidAddress(m) {
				return "", fmt.Errorf("%w: member %q of %q", ErrInvalid, m, a)
			}
			keys[a+":"+m] = true
		}
	}
	out := make([]string, 0, len(keys))
	for k := range keys {
		out = append(out, k)
	}
	sort.Strings(out)
	var b strings.Builder
	b.WriteString("# managed by panel-daemon: <list> (members only) and <list>:<member>\n")
	for _, k := range out {
		b.WriteString(k + "\n")
	}
	return b.String(), nil
}

// PutLists vervangt lists.map (alleen schrijven als er iets verandert; Rspamd leest de map zelf opnieuw in).
func (s *Service) PutLists(ctx context.Context, lists []MailList) error {
	content, err := RenderListsMap(lists)
	if err != nil {
		return err
	}
	s.dkimMu.Lock()
	defer s.dkimMu.Unlock()
	if cur, err := s.exec(ctx, s.cfg.Rspamd, nil, "cat", "--", s.cfg.DKIMDir+"/"+ListsMap); err == nil && cur == content {
		return nil
	}
	return s.writeFile(ctx, ListsMap, []byte(content))
}

// ---------- gedeelde mailboxen ----------

// ACLMember is een lid van een gedeelde mailbox.
type ACLMember struct {
	Address string `json:"address"`
	Rights  string `json:"rights"`
}

// ACLRights: Dovecot-rechten per niveau (doveadm acl set).
var ACLRights = map[string][]string{
	"read":  {"lookup", "read", "write-seen"},
	"write": {"lookup", "read", "write", "write-seen", "write-deleted", "insert", "post", "expunge", "create", "delete"},
}

// ValidFolder: IMAP-mapnaam (UTF-8, scheidingsteken `/`) zonder stuurtekens, wildcards, lege delen of delen met een
// punt vooraan (Maildir++ gebruikt de punt als scheidingsteken op schijf).
func ValidFolder(f string) bool {
	if f == "" || len(f) > 200 || !utf8.ValidString(f) || strings.HasPrefix(f, "-") {
		return false
	}
	if strings.ContainsAny(f, "*%\\") || strings.ContainsFunc(f, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
		return false
	}
	for _, p := range strings.Split(f, "/") {
		if p == "" || strings.HasPrefix(p, ".") || strings.TrimSpace(p) != p {
			return false
		}
	}
	return true
}

// Folder is één map met het aantal berichten (nil = onbekend).
type Folder struct {
	Name     string `json:"name"`
	Messages *int   `json:"messages,omitempty"`
}

// Folders geeft de eigen mappen van een mailbox (zonder de gedeelde namespace).
func (s *Service) Folders(ctx context.Context, address string) ([]Folder, error) {
	address = lower(address)
	if !ValidAddress(address) {
		return nil, fmt.Errorf("%w: address", ErrInvalid)
	}
	out, err := s.exec(ctx, s.cfg.Dovecot, nil, "doveadm", "-f", "tab", "mailbox", "status", "-u", address, "messages", "*")
	if err != nil {
		var ee *ExecError
		if errors.As(err, &ee) && ee.Code == 67 {
			return nil, fmt.Errorf("%w: unknown mailbox", ErrNotFound)
		}
		return nil, err
	}
	return parseFolderStatus(out), nil
}

func parseFolderStatus(out string) []Folder {
	list := []Folder{}
	for i, line := range strings.Split(strings.TrimRight(out, "\n"), "\n") {
		if i == 0 || line == "" { // kopregel "mailbox\tmessages"
			continue
		}
		name, n, _ := strings.Cut(line, "\t")
		if name == "" || strings.HasPrefix(name, "Shared/") || !utf8.ValidString(name) {
			continue
		}
		f := Folder{Name: name}
		var c int
		if _, err := fmt.Sscanf(strings.TrimSpace(n), "%d", &c); err == nil {
			f.Messages = &c
		}
		list = append(list, f)
	}
	sort.Slice(list, func(a, b int) bool {
		if (list[a].Name == "INBOX") != (list[b].Name == "INBOX") {
			return list[a].Name == "INBOX"
		}
		return list[a].Name < list[b].Name
	})
	return list
}

// PutACL vervangt de leden van een gedeelde mailbox: op elke map de regels `user=<lid>` zetten of weghalen, daarna
// `doveadm acl recalc` (de gedeelde-mailboxen-dict, zodat leden hem onder Shared/ zien).
func (s *Service) PutACL(ctx context.Context, owner string, members []ACLMember) error {
	owner = lower(owner)
	if !ValidAddress(owner) || len(members) > MaxACLMembers {
		return fmt.Errorf("%w: owner or members", ErrInvalid)
	}
	want := map[string][]string{}
	for _, m := range members {
		a := lower(m.Address)
		r, ok := ACLRights[m.Rights]
		if !ValidAddress(a) || !ok || a == owner {
			return fmt.Errorf("%w: member %q", ErrInvalid, m.Address)
		}
		want["user="+a] = r
	}
	folders, err := s.Folders(ctx, owner)
	if err != nil {
		return err
	}
	for _, f := range folders {
		cur, err := s.aclIDs(ctx, owner, f.Name)
		if err != nil {
			return err
		}
		for _, id := range cur {
			if _, keep := want[id]; !keep {
				if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "doveadm", "acl", "delete", "-u", owner, f.Name, id); err != nil {
					return err
				}
			}
		}
		ids := make([]string, 0, len(want))
		for id := range want {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		for _, id := range ids {
			argv := append([]string{"doveadm", "acl", "set", "-u", owner, f.Name, id}, want[id]...)
			if _, err := s.exec(ctx, s.cfg.Dovecot, nil, argv...); err != nil {
				return err
			}
		}
	}
	_, err = s.exec(ctx, s.cfg.Dovecot, nil, "doveadm", "acl", "recalc", "-u", owner)
	return err
}

// aclIDs: de `user=`-regels op een map (doveadm -f tab acl get: kolommen id, global, rights).
func (s *Service) aclIDs(ctx context.Context, owner, folder string) ([]string, error) {
	out, err := s.exec(ctx, s.cfg.Dovecot, nil, "doveadm", "-f", "tab", "acl", "get", "-u", owner, folder)
	if err != nil {
		return nil, err
	}
	var ids []string
	for i, line := range strings.Split(strings.TrimRight(out, "\n"), "\n") {
		if i == 0 {
			continue
		}
		id, _, _ := strings.Cut(line, "\t")
		if strings.HasPrefix(id, "user=") {
			ids = append(ids, id)
		}
	}
	return ids, nil
}
