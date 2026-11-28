package webmail

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

// Event is een websocket-bericht van de webmail (plat JSON met `event`).
type Event map[string]any

type uevKind int

const (
	uevExists uevKind = iota
	uevExpunge
	uevFlags
)

type uev struct {
	kind  uevKind
	n     uint32 // exists: aantal; expunge/flags: volgnummer
	uid   imap.UID
	flags []imap.Flag
}

type counts struct{ unseen, total uint32 }

// watcher bewaakt INBOX met IDLE (aparte verbinding, niet uit de pool) en de andere geabonneerde mappen met
// periodieke STATUS.
type watcher struct {
	s       *Service
	mailbox string
	emit    func(Event)

	mu      sync.Mutex
	pending []uev
	wake    chan struct{}

	c      *imapclient.Client
	uids   []imap.UID // volgnummer-1 → UID in INBOX
	maxUID imap.UID
	known  bool // uids is ooit gevuld (voor resync na herverbinden)
	counts map[string]counts
}

// Watch stuurt events voor mailbox tot ctx afloopt. Bij een verbroken verbinding verbindt hij opnieuw (met
// oplopende wachttijd) en meldt hij wat er intussen veranderde. Fatale fouten (master-login geweigerd,
// niet geconfigureerd) geven een error terug.
func (s *Service) Watch(ctx context.Context, mailbox string, emit func(Event)) error {
	if err := ValidateMailbox(mailbox); err != nil {
		return err
	}
	w := &watcher{s: s, mailbox: mailbox, emit: emit, wake: make(chan struct{}, 1), counts: map[string]counts{}}
	backoff := time.Second
	reported := false
	for {
		err := w.session(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if errors.Is(err, ErrAuth) || errors.Is(err, ErrNotConfigured) || errors.Is(err, ErrInvalid) {
			return err
		}
		if err != nil && !reported {
			emit(Event{"event": "error", "message": "mail server unreachable, retrying"})
			reported = true
		}
		if err == nil {
			backoff = time.Second
			reported = false
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

func (w *watcher) signal() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

func (w *watcher) push(e uev) {
	w.mu.Lock()
	w.pending = append(w.pending, e)
	w.mu.Unlock()
	w.signal()
}

func (w *watcher) handler() *imapclient.UnilateralDataHandler {
	return &imapclient.UnilateralDataHandler{
		Expunge: func(seq uint32) { w.push(uev{kind: uevExpunge, n: seq}) },
		Mailbox: func(d *imapclient.UnilateralDataMailbox) {
			if d.NumMessages != nil {
				w.push(uev{kind: uevExists, n: *d.NumMessages})
			}
		},
		Fetch: func(m *imapclient.FetchMessageData) {
			buf, err := m.Collect()
			if err != nil || buf == nil || buf.Flags == nil {
				return
			}
			w.push(uev{kind: uevFlags, n: m.SeqNum, uid: buf.UID, flags: buf.Flags})
		},
	}
}

// session: één verbinding, tot een fout of ctx.Done.
func (w *watcher) session(ctx context.Context) error {
	c, err := w.s.dial(w.mailbox, w.handler())
	if err != nil {
		return err
	}
	w.c = c
	defer func() {
		_ = c.Close()
		w.c = nil
	}()
	stop := context.AfterFunc(ctx, func() { _ = c.Close() })
	defer stop()

	if _, err := c.Select("INBOX", nil).Wait(); err != nil {
		return err
	}
	w.mu.Lock()
	w.pending = nil
	w.mu.Unlock()
	if err := w.resync(); err != nil {
		return err
	}
	if err := w.inboxCounts(); err != nil {
		return err
	}
	if err := w.otherCounts(); err != nil {
		return err
	}
	hasIdle := c.Caps().Has(imap.CapIdle) || c.Caps().Has(imap.CapIMAP4rev2)
	tick := time.NewTicker(w.s.cfg.StatusInterval)
	defer tick.Stop()
	var poll <-chan time.Time // zonder IDLE: elke 15 s NOOP
	if !hasIdle {
		pt := time.NewTicker(15 * time.Second)
		defer pt.Stop()
		poll = pt.C
	}
	for {
		var idle *imapclient.IdleCommand
		if hasIdle {
			idle, err = c.Idle()
			if err != nil {
				return err
			}
		}
		statusDue := false
		select {
		case <-ctx.Done():
		case <-c.Closed():
		case <-w.wake:
		case <-tick.C:
			statusDue = true
		case <-poll:
		}
		if idle != nil {
			if err := idle.Close(); err != nil {
				return err
			}
			if err := idle.Wait(); err != nil {
				return err
			}
		}
		if ctx.Err() != nil {
			return nil
		}
		if isClosed(c) {
			return errors.New("connection closed")
		}
		if !hasIdle {
			if err := c.Noop().Wait(); err != nil {
				return err
			}
		}
		if err := w.process(); err != nil {
			return err
		}
		if statusDue {
			if err := w.otherCounts(); err != nil {
				return err
			}
		}
	}
}

// resync leest alle UIDs van INBOX; na een herverbinding meldt hij nieuwe en verdwenen berichten.
func (w *watcher) resync() error {
	sd, err := w.c.UIDSearch(&imap.SearchCriteria{}, nil).Wait()
	if err != nil {
		return err
	}
	now := sd.AllUIDs()
	slices.Sort(now)
	if w.known {
		for _, u := range w.uids {
			if _, found := slices.BinarySearch(now, u); !found {
				w.emit(Event{"event": "expunge", "folder": "INBOX", "uid": uint32(u)})
			}
		}
		for _, u := range now {
			if u > w.maxUID {
				w.emit(Event{"event": "new_mail", "folder": "INBOX", "uid": uint32(u)})
			}
		}
	}
	w.uids = now
	w.known = true
	if len(now) > 0 {
		w.maxUID = max(w.maxUID, now[len(now)-1])
	}
	return nil
}

// process verwerkt de verzamelde EXISTS/EXPUNGE/FETCH-meldingen in volgorde.
func (w *watcher) process() error {
	w.mu.Lock()
	evs := w.pending
	w.pending = nil
	w.mu.Unlock()
	if len(evs) == 0 {
		return nil
	}
	exists := -1
	changed := false
	for _, e := range evs {
		switch e.kind {
		case uevExpunge:
			if e.n >= 1 && int(e.n) <= len(w.uids) {
				u := w.uids[e.n-1]
				w.uids = slices.Delete(w.uids, int(e.n-1), int(e.n))
				w.emit(Event{"event": "expunge", "folder": "INBOX", "uid": uint32(u)})
			}
			if exists > 0 {
				exists--
			}
			changed = true
		case uevExists:
			exists = int(e.n)
			changed = true
		case uevFlags:
			uid := e.uid
			if uid == 0 && e.n >= 1 && int(e.n) <= len(w.uids) {
				uid = w.uids[e.n-1]
			}
			if uid == 0 {
				continue
			}
			fl := []string{}
			for _, f := range e.flags {
				if f != imap.Flag(`\Recent`) {
					fl = append(fl, string(f))
				}
			}
			w.emit(Event{"event": "flags", "folder": "INBOX", "uid": uint32(uid), "flags": fl})
			changed = true
		}
	}
	if exists > len(w.uids) {
		sd, err := w.c.UIDSearch(&imap.SearchCriteria{UID: []imap.UIDSet{{imap.UIDRange{Start: w.maxUID + 1, Stop: 0}}}}, nil).Wait()
		if err != nil {
			return err
		}
		nu := sd.AllUIDs()
		slices.Sort(nu)
		for _, u := range nu {
			if u <= w.maxUID {
				continue // "n:*" geeft altijd het laatste bericht terug
			}
			w.uids = append(w.uids, u)
			w.maxUID = u
			w.emit(Event{"event": "new_mail", "folder": "INBOX", "uid": uint32(u)})
		}
		if len(w.uids) != exists {
			if err := w.resync(); err != nil {
				return err
			}
		}
	}
	if changed {
		return w.inboxCounts()
	}
	return nil
}

func (w *watcher) setCounts(folder string, c counts) {
	if old, ok := w.counts[folder]; ok && old == c {
		return
	}
	w.counts[folder] = c
	w.emit(Event{"event": "folder_counts", "folder": folder, "unseen": c.unseen, "total": c.total})
}

func (w *watcher) inboxCounts() error {
	sd, err := w.c.UIDSearch(&imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}, nil).Wait()
	if err != nil {
		return err
	}
	w.setCounts("INBOX", counts{unseen: uint32(len(sd.AllUIDs())), total: uint32(len(w.uids))})
	return nil
}

// otherCounts: STATUS van de geabonneerde mappen behalve INBOX (hoogstens 100).
func (w *watcher) otherCounts() error {
	fs, err := listFolders(w.c, false)
	if err != nil {
		return err
	}
	n := 0
	for _, f := range fs {
		if f.Name == "INBOX" || !f.Subscribed {
			continue
		}
		if n++; n > 100 {
			break
		}
		st, err := w.c.Status(f.Name, &imap.StatusOptions{NumMessages: true, NumUnseen: true}).Wait()
		if err != nil {
			var ie *imap.Error
			if errors.As(err, &ie) {
				continue
			}
			return err
		}
		var c counts
		if st.NumMessages != nil {
			c.total = *st.NumMessages
		}
		if st.NumUnseen != nil {
			c.unseen = *st.NumUnseen
		}
		w.setCounts(f.Name, c)
	}
	return nil
}
