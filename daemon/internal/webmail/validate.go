package webmail

import (
	"fmt"
	"mime"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/emersion/go-imap/v2"
)

var (
	mailboxRe = regexp.MustCompile(`^[a-z0-9!#$%&'+/=?^_{|}~-]+(\.[a-z0-9!#$%&'+/=?^_{|}~-]+)*@[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$`)
	// addrRe: een ontvanger/afzender (hoofdletters toegestaan, local part iets ruimer).
	addrRe     = regexp.MustCompile(`^[A-Za-z0-9!#$%&'+/=?^_{|}~.-]+@[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$`)
	partRe     = regexp.MustCompile(`^[1-9][0-9]{0,3}(\.[1-9][0-9]{0,3}){0,15}$`)
	keywordRe  = regexp.MustCompile(`^\$?[A-Za-z0-9_-]{1,64}$`)
	ctypeRe    = regexp.MustCompile(`^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$`)
	contentRe  = regexp.MustCompile(`^[A-Za-z0-9!#$%&'*+/=?^_{|}~.@-]{1,200}$`)
	msgIDRe    = regexp.MustCompile(`^[\x21-\x3b\x3d\x3f-\x7e]{1,250}$`) // printbaar, zonder < en >
	systemFlag = map[string]imap.Flag{
		`\seen`: imap.FlagSeen, `\flagged`: imap.FlagFlagged, `\answered`: imap.FlagAnswered, `\draft`: imap.FlagDraft,
	}
)

// MaxUIDs per aanvraag.
const MaxUIDs = 1000

// ValidateMailbox controleert een mailboxadres (lowercase, geen `*`: dat is het scheidingsteken van de master-login).
func ValidateMailbox(a string) error {
	if len(a) > 254 || !mailboxRe.MatchString(a) || strings.Contains(a, "*") {
		return fmt.Errorf("%w: mailbox must be a lowercase e-mail address", ErrInvalid)
	}
	if at := strings.IndexByte(a, '@'); at > 64 {
		return fmt.Errorf("%w: local part too long", ErrInvalid)
	}
	return nil
}

// ValidateAddress controleert een e-mailadres van een ontvanger of afzender.
func ValidateAddress(a string) error {
	if len(a) > 254 || !addrRe.MatchString(a) || strings.Contains(a, "..") || strings.HasPrefix(a, ".") || strings.Contains(a, ".@") {
		return fmt.Errorf("%w: invalid address %q", ErrInvalid, truncate(a, 80))
	}
	return nil
}

// ValidateFolder controleert een mapnaam: UTF-8, geen controletekens, geen IMAP-wildcards (* en %), geen lege
// segmenten of `..`, hoogstens 255 bytes.
func ValidateFolder(name string) error {
	bad := func(why string) error { return fmt.Errorf("%w: folder %s", ErrInvalid, why) }
	if name == "" || len(name) > 255 {
		return bad("must be 1-255 bytes")
	}
	if !utf8.ValidString(name) {
		return bad("is not UTF-8")
	}
	for _, r := range name {
		if unicode.IsControl(r) || r == '*' || r == '%' || r == '\\' || r == '"' || r == 0x7f || r == utf8.RuneError {
			return bad("contains a forbidden character")
		}
	}
	if strings.TrimSpace(name) != name {
		return bad("has leading or trailing spaces")
	}
	for _, seg := range strings.FieldsFunc(name, func(r rune) bool { return r == '/' || r == '.' }) {
		if strings.TrimSpace(seg) == "" {
			return bad("has an empty segment")
		}
	}
	if strings.Contains(name, "..") || strings.Contains(name, "//") || strings.HasPrefix(name, "/") || strings.HasSuffix(name, "/") ||
		strings.HasPrefix(name, ".") || strings.HasSuffix(name, ".") {
		return bad("has an empty segment")
	}
	return nil
}

// ValidateUIDs controleert een lijst uids (1..2^32-1, 1..MaxUIDs stuks).
func ValidateUIDs(uids []uint32) error {
	if len(uids) == 0 || len(uids) > MaxUIDs {
		return fmt.Errorf("%w: uids must contain 1-%d items", ErrInvalid, MaxUIDs)
	}
	for _, u := range uids {
		if u == 0 {
			return fmt.Errorf("%w: uid 0", ErrInvalid)
		}
	}
	return nil
}

func uidSet(uids []uint32) imap.UIDSet {
	var s imap.UIDSet
	for _, u := range uids {
		s.AddNum(imap.UID(u))
	}
	return s
}

// ParsePart leest een part-id als "1.2" (IMAP-sectienummering).
func ParsePart(p string) ([]int, error) {
	if !partRe.MatchString(p) {
		return nil, fmt.Errorf("%w: invalid part id", ErrInvalid)
	}
	var out []int
	for _, s := range strings.Split(p, ".") {
		n, _ := strconv.Atoi(s)
		out = append(out, n)
	}
	return out, nil
}

func partString(path []int) string {
	ss := make([]string, len(path))
	for i, n := range path {
		ss[i] = strconv.Itoa(n)
	}
	return strings.Join(ss, ".")
}

// ParseFlags zet vlagnamen om (\Seen, \Flagged, \Answered, \Draft en keywords als $Forwarded/$Junk/$NotJunk).
// \Deleted is niet toegestaan (daarvoor is delete).
func ParseFlags(in []string) ([]imap.Flag, error) {
	if len(in) > 20 {
		return nil, fmt.Errorf("%w: too many flags", ErrInvalid)
	}
	var out []imap.Flag
	for _, f := range in {
		if strings.HasPrefix(f, `\`) {
			sf, ok := systemFlag[strings.ToLower(f)]
			if !ok {
				return nil, fmt.Errorf("%w: flag %q not allowed", ErrInvalid, truncate(f, 40))
			}
			out = append(out, sf)
			continue
		}
		if !keywordRe.MatchString(f) {
			return nil, fmt.Errorf("%w: flag %q not allowed", ErrInvalid, truncate(f, 40))
		}
		out = append(out, imap.Flag(f))
	}
	return out, nil
}

// ValidateMsgIDs controleert Message-ID's (zonder < >).
func ValidateMsgIDs(ids []string) error {
	if len(ids) > 100 {
		return fmt.Errorf("%w: too many references", ErrInvalid)
	}
	for _, id := range ids {
		if !msgIDRe.MatchString(id) || !strings.Contains(id, "@") {
			return fmt.Errorf("%w: invalid message id", ErrInvalid)
		}
	}
	return nil
}

// cleanContentType geeft een veilig MIME-type (anders application/octet-stream).
func cleanContentType(ct string) string {
	mt, _, err := mime.ParseMediaType(ct)
	if err != nil || !ctypeRe.MatchString(mt) {
		return "application/octet-stream"
	}
	return mt
}

// cleanFilename haalt paden, controletekens en aanhalingstekens weg.
func cleanFilename(n string) string {
	if i := strings.LastIndexAny(n, `/\`); i >= 0 {
		n = n[i+1:]
	}
	n = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '"' || r == utf8.RuneError {
			return -1
		}
		return r
	}, n)
	n = strings.TrimSpace(n)
	if n == "" || n == "." || n == ".." {
		n = "attachment"
	}
	return truncate(n, 200)
}

// oneLine haalt CR/LF en andere controletekens uit een headerwaarde.
func oneLine(s string, max int) string {
	s = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '\t' {
			return ' '
		}
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
	return truncate(strings.TrimSpace(s), max)
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}
