package webmail

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode"
)

// Vacation is de afwezigheidsmelding (Sieve-script `vacation` in panel-dovecot).
type Vacation struct {
	Enabled  bool    `json:"enabled"`
	Subject  string  `json:"subject"`
	Body     string  `json:"body"`
	FromDate *string `json:"from_date,omitempty"` // YYYY-MM-DD (inclusief)
	ToDate   *string `json:"to_date,omitempty"`   // YYYY-MM-DD (inclusief)
	// Addresses: eigen adressen/aliassen waarvoor de melding geldt (:addresses); leeg = alleen het mailboxadres.
	Addresses []string `json:"addresses,omitempty"`
}

// VacationScript is de naam van het Sieve-script.
const VacationScript = "vacation"

const metaPrefix = "# panel-webmail-meta: "

func (v *Vacation) validate() error {
	v.Subject = oneLine(v.Subject, 1000)
	if len(v.Subject) > 200 {
		return fmt.Errorf("%w: subject too long (max 200)", ErrInvalid)
	}
	v.Body = strings.ReplaceAll(v.Body, "\r\n", "\n")
	v.Body = strings.Map(func(r rune) rune {
		if r != '\n' && r != '\t' && unicode.IsControl(r) {
			return -1
		}
		return r
	}, v.Body)
	if len(v.Body) > 20000 {
		return fmt.Errorf("%w: body too long (max 20000)", ErrInvalid)
	}
	if v.Enabled && strings.TrimSpace(v.Body) == "" {
		return fmt.Errorf("%w: body is required", ErrInvalid)
	}
	var from, to time.Time
	for _, p := range []**string{&v.FromDate, &v.ToDate} {
		if *p == nil {
			continue
		}
		if **p == "" {
			*p = nil
			continue
		}
		d, err := time.Parse("2006-01-02", **p)
		if err != nil {
			return fmt.Errorf("%w: dates must be YYYY-MM-DD", ErrInvalid)
		}
		if p == &v.FromDate {
			from = d
		} else {
			to = d
		}
	}
	if !from.IsZero() && !to.IsZero() && to.Before(from) {
		return fmt.Errorf("%w: to_date is before from_date", ErrInvalid)
	}
	if len(v.Addresses) > 50 {
		return fmt.Errorf("%w: too many addresses", ErrInvalid)
	}
	for i, a := range v.Addresses {
		v.Addresses[i] = strings.ToLower(strings.TrimSpace(a))
		if err := ValidateAddress(v.Addresses[i]); err != nil {
			return err
		}
	}
	return nil
}

func sieveQuote(s string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) + `"`
}

// VacationSieve maakt het Sieve-script (vacation-extensie, :days 1, datums via currentdate). De instellingen
// staan er als JSON in een commentaarregel bij, zodat GET ze terug kan geven.
func VacationSieve(mailbox string, v Vacation) string {
	meta, _ := json.Marshal(v)
	var b strings.Builder
	b.WriteString("# Afwezigheidsmelding, beheerd door de webmail van het panel. Niet met de hand wijzigen.\n")
	b.WriteString(metaPrefix + base64.StdEncoding.EncodeToString(meta) + "\n")
	dated := v.FromDate != nil || v.ToDate != nil
	if dated {
		b.WriteString(`require ["vacation", "date", "relational"];` + "\n")
	} else {
		b.WriteString(`require ["vacation"];` + "\n")
	}
	addrs := []string{mailbox}
	for _, a := range v.Addresses {
		if a != mailbox {
			addrs = append(addrs, a)
		}
	}
	q := make([]string, len(addrs))
	for i, a := range addrs {
		q[i] = sieveQuote(a)
	}
	action := "vacation :days 1"
	if v.Subject != "" {
		action += " :subject " + sieveQuote(v.Subject)
	}
	action += " :addresses [" + strings.Join(q, ", ") + "] " + sieveQuote(v.Body) + ";\n"
	if !dated {
		b.WriteString(action)
		return b.String()
	}
	var tests []string
	if v.FromDate != nil {
		tests = append(tests, `currentdate :value "ge" "date" `+sieveQuote(*v.FromDate))
	}
	if v.ToDate != nil {
		tests = append(tests, `currentdate :value "le" "date" `+sieveQuote(*v.ToDate))
	}
	b.WriteString("if allof (" + strings.Join(tests, ", ") + ") {\n  " + action + "}\n")
	return b.String()
}

func parseVacationMeta(script string) (Vacation, bool) {
	sc := bufio.NewScanner(strings.NewReader(script))
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		if rest, ok := strings.CutPrefix(sc.Text(), metaPrefix); ok {
			raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(rest))
			if err != nil {
				return Vacation{}, false
			}
			var v Vacation
			if json.Unmarshal(raw, &v) != nil {
				return Vacation{}, false
			}
			return v, true
		}
	}
	return Vacation{}, false
}

// sieveState: bestaat het script en is het actief (`doveadm sieve list`: "<naam> ACTIVE").
func (s *Service) sieveState(ctx context.Context, mailbox string) (exists, active bool, err error) {
	out, err := s.exec.Doveadm(ctx, nil, "sieve", "list", "-u", mailbox)
	if err != nil {
		return false, false, err
	}
	for _, l := range strings.Split(out, "\n") {
		f := strings.Fields(l)
		if len(f) > 0 && f[0] == VacationScript {
			return true, len(f) > 1 && strings.EqualFold(f[1], "ACTIVE"), nil
		}
	}
	return false, false, nil
}

// GetVacation leest de afwezigheidsmelding.
func (s *Service) GetVacation(ctx context.Context, mailbox string) (Vacation, error) {
	if err := ValidateMailbox(mailbox); err != nil {
		return Vacation{}, err
	}
	if s.exec == nil {
		return Vacation{}, ErrNotRunning
	}
	exists, active, err := s.sieveState(ctx, mailbox)
	if err != nil || !exists {
		return Vacation{Addresses: nil}, err
	}
	script, err := s.exec.Doveadm(ctx, nil, "sieve", "get", "-u", mailbox, VacationScript)
	if err != nil {
		return Vacation{}, err
	}
	v, _ := parseVacationMeta(script)
	v.Enabled = active
	return v, nil
}

// PutVacation schrijft het script; enabled = activeren, anders (als het actief was) deactiveren.
func (s *Service) PutVacation(ctx context.Context, mailbox string, v Vacation) error {
	if err := ValidateMailbox(mailbox); err != nil {
		return err
	}
	if err := v.validate(); err != nil {
		return err
	}
	if s.exec == nil {
		return ErrNotRunning
	}
	args := []string{"sieve", "put", "-u", mailbox}
	if v.Enabled {
		args = append(args, "-a")
	}
	args = append(args, VacationScript)
	if _, err := s.exec.Doveadm(ctx, strings.NewReader(VacationSieve(mailbox, v)), args...); err != nil {
		return err
	}
	if !v.Enabled {
		_, active, err := s.sieveState(ctx, mailbox)
		if err != nil {
			return err
		}
		if active {
			_, err = s.exec.Doveadm(ctx, nil, "sieve", "deactivate", "-u", mailbox)
			return err
		}
	}
	return nil
}

// DeleteVacation deactiveert en verwijdert het script (bestond het niet: geen fout).
func (s *Service) DeleteVacation(ctx context.Context, mailbox string) error {
	if err := ValidateMailbox(mailbox); err != nil {
		return err
	}
	if s.exec == nil {
		return ErrNotRunning
	}
	exists, active, err := s.sieveState(ctx, mailbox)
	if err != nil || !exists {
		return err
	}
	if active {
		if _, err := s.exec.Doveadm(ctx, nil, "sieve", "deactivate", "-u", mailbox); err != nil {
			return err
		}
	}
	_, err = s.exec.Doveadm(ctx, nil, "sieve", "delete", "-u", mailbox, VacationScript)
	return err
}
