package backup

import (
	"context"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeStore: put wacht op release (en negeert ctx, zoals een hangende netwerkschrijfactie), daarna ok of fout.
type fakeStore struct {
	release chan error
	mu      sync.Mutex
	removed []string
	closed  chan struct{}
}

func newFakeStore() *fakeStore {
	return &fakeStore{release: make(chan error, 1), closed: make(chan struct{})}
}

func (f *fakeStore) put(_ context.Context, _ string, r io.Reader) (int64, error) {
	select {
	case err := <-f.release:
		if err != nil {
			return 0, err
		}
		return io.Copy(io.Discard, r)
	case <-f.closed:
		return 0, errors.New("closed")
	}
}
func (f *fakeStore) get(context.Context, string) (io.ReadCloser, int64, error) { return nil, 0, nil }
func (f *fakeStore) remove(_ context.Context, key string) error {
	f.mu.Lock()
	f.removed = append(f.removed, key)
	f.mu.Unlock()
	return nil
}
func (f *fakeStore) Close() error { close(f.closed); return nil }
func (f *fakeStore) removedKeys() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.removed...)
}

func TestPutStreamCancel(t *testing.T) {
	// Gewoon: geen overdracht, geen remove.
	st := newFakeStore()
	st.release <- nil
	n, err, handed := putStream(context.Background(), "loc", st, "k", strings.NewReader("abc"))
	if n != 3 || err != nil || handed || len(st.removedKeys()) != 0 {
		t.Fatalf("ok: %d %v %v %v", n, err, handed, st.removedKeys())
	}
	// Fout zonder annulering: meteen opruimen, geen overdracht.
	st = newFakeStore()
	st.release <- errors.New("boom")
	if _, err, handed := putStream(context.Background(), "loc", st, "k", strings.NewReader("abc")); err == nil || handed || len(st.removedKeys()) != 1 {
		t.Fatalf("fail: %v %v %v", err, handed, st.removedKeys())
	}

	// Annuleren terwijl put hangt: meteen terug; komt de upload daarna toch af, dan gaat het object weg en sluit st.
	st = newFakeStore()
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(20 * time.Millisecond); cancel() }()
	start := time.Now()
	_, err, handed = putStream(ctx, "loc", st, "late", strings.NewReader("abc"))
	if !errors.Is(err, context.Canceled) || !handed || time.Since(start) > time.Second {
		t.Fatalf("cancel: %v %v after %v", err, handed, time.Since(start))
	}
	st.release <- nil
	select {
	case <-st.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("store not closed after the background put")
	}
	if k := st.removedKeys(); len(k) != 1 || k[0] != "late" {
		t.Fatalf("removed %v", k)
	}

	// Blijft put hangen, dan gaat st na abandonGrace dicht (dat maakt de put los).
	old := abandonGrace
	abandonGrace = 50 * time.Millisecond
	defer func() { abandonGrace = old }()
	st = newFakeStore()
	ctx, cancel = context.WithCancel(context.Background())
	cancel()
	// Eigen locatie: met een al geannuleerde ctx wacht putStream niet op het opruimen van eerdere rondes (-count).
	if _, err, handed := putStream(ctx, "loc-hung-"+time.Now().String(), st, "k", strings.NewReader("abc")); !handed || err == nil {
		t.Fatalf("hung: %v %v", err, handed)
	}
	select {
	case <-st.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("hung store not closed after abandonGrace")
	}
}

// TestPutObjectDeadS3: PutObjectSums naar een S3 die verbindingen aanneemt maar nooit antwoordt, keert bij annuleren
// meteen terug (de bucketnaam is geldig, dus het verzoek gaat echt de deur uit).
func TestPutObjectDeadS3(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	got := make(chan net.Conn, 16)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			got <- c
		}
	}()
	loc := S3{Endpoint: "http://" + ln.Addr().String(), Bucket: "panel-test", Region: "us-east-1", AccessKey: "a", SecretKey: "s", PathStyle: true}
	ctx, cancel := context.WithCancel(context.Background())
	pr, pw := io.Pipe()
	defer pw.Close()
	done := make(chan error, 1)
	go func() {
		_, err := PutObjectSums(ctx, loc, "panel-backups/x.age", pr)
		pr.CloseWithError(errors.New("upload ended"))
		done <- err
	}()
	var c net.Conn
	select {
	case c = <-got:
	case <-time.After(10 * time.Second):
		t.Fatal("no request to S3")
	}
	defer c.Close()
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("PutObjectSums did not return after cancel")
	}
}
