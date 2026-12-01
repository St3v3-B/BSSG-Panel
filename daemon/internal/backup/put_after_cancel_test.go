package backup

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

// dirLocation bootst een S3-dienst met mappen na (rclone serve s3, MinIO op een bestandssysteem): een DELETE haalt de
// lege map weg, en een upload die op dat moment in die map loopt, mislukt (in CI: "Internal Error", daarna
// "archiving: world.bin: upload ended").
type dirLocation struct {
	mu      sync.Mutex
	objects map[string]string
	active  map[*dirPut]bool
	log     []string
}

type dirPut struct {
	key    string
	broken chan struct{}
}

func newDirLocation() *dirLocation {
	return &dirLocation{objects: map[string]string{}, active: map[*dirPut]bool{}}
}

func (l *dirLocation) events() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.log...)
}

func (l *dirLocation) object(key string) (string, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	v, ok := l.objects[key]
	return v, ok
}

// dirStore is één verbinding met een dirLocation. Met hang wacht put (los van ctx, zoals een hangende
// netwerkschrijfactie) op een uitslag: nil = de upload komt toch af, anders die fout.
type dirStore struct {
	loc       *dirLocation
	hang      chan error
	closeOnce sync.Once
	closed    chan struct{}
}

func (l *dirLocation) store(hang bool) *dirStore {
	s := &dirStore{loc: l, closed: make(chan struct{})}
	if hang {
		s.hang = make(chan error, 1)
	}
	return s
}

func dirOf(key string) string { return key[:strings.LastIndex(key, "/")+1] }

var errDirGone = errors.New("Internal Error: file does not exist")

func (s *dirStore) put(_ context.Context, key string, r io.Reader) (int64, error) {
	p := &dirPut{key: key, broken: make(chan struct{})}
	s.loc.mu.Lock()
	s.loc.active[p] = true
	s.loc.log = append(s.loc.log, "put "+key)
	s.loc.mu.Unlock()
	defer func() {
		s.loc.mu.Lock()
		delete(s.loc.active, p)
		s.loc.mu.Unlock()
	}()
	if s.hang != nil {
		select {
		case err := <-s.hang:
			if err != nil {
				return 0, err
			}
			// De laatste stap (alle data was al verstuurd) lukte toch: het oude object bestaat.
			s.loc.mu.Lock()
			s.loc.objects[key] = "oud"
			s.loc.log = append(s.loc.log, "stored "+key)
			s.loc.mu.Unlock()
			return 3, nil
		case <-s.closed:
			return 0, errors.New("connection closed")
		}
	}
	var buf strings.Builder
	chunk := make([]byte, 4)
	for {
		select {
		case <-p.broken:
			return 0, errDirGone
		default:
		}
		n, err := r.Read(chunk)
		buf.Write(chunk[:n])
		if err == io.EOF {
			break
		}
		if err != nil {
			return 0, err
		}
		time.Sleep(time.Millisecond) // een upload duurt even
	}
	s.loc.mu.Lock()
	defer s.loc.mu.Unlock()
	select {
	case <-p.broken:
		return 0, errDirGone
	default:
	}
	s.loc.objects[key] = buf.String()
	s.loc.log = append(s.loc.log, "stored "+key)
	return int64(buf.Len()), nil
}

func (s *dirStore) get(context.Context, string) (io.ReadCloser, int64, error) { return nil, 0, nil }

func (s *dirStore) remove(_ context.Context, key string) error {
	s.loc.mu.Lock()
	defer s.loc.mu.Unlock()
	delete(s.loc.objects, key)
	s.loc.log = append(s.loc.log, "remove "+key)
	dir := dirOf(key)
	for k := range s.loc.objects {
		if dirOf(k) == dir {
			return nil
		}
	}
	// De map is leeg en gaat weg: lopende uploads in die map breken af.
	for p := range s.loc.active {
		if dirOf(p.key) == dir {
			close(p.broken)
			delete(s.loc.active, p)
		}
	}
	return nil
}

func (s *dirStore) Close() error { s.closeOnce.Do(func() { close(s.closed) }); return nil }

// cancelHanging start een upload die blijft hangen en annuleert hem: hij is daarna overgedragen aan de
// opruim-goroutine, die dus nog loopt.
func cancelHanging(t *testing.T, loc string, st *dirStore, key string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	pr, pw := io.Pipe()
	defer pw.Close()
	go func() { time.Sleep(20 * time.Millisecond); cancel() }()
	_, err, handed := putStream(ctx, loc, st, key, pr)
	pr.CloseWithError(errors.New("upload ended"))
	if !errors.Is(err, context.Canceled) || !handed {
		t.Fatalf("cancel: %v %v", err, handed)
	}
}

func waitClosed(t *testing.T, st *dirStore) {
	t.Helper()
	select {
	case <-st.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("opruim-goroutine niet klaar")
	}
}

func startedPut(loc *dirLocation, key string) bool {
	for _, e := range loc.events() {
		if e == "put "+key {
			return true
		}
	}
	return false
}

// TestPutStreamAfterCancel: annuleren, direct gevolgd door een nieuwe upload naar dezelfde locatie terwijl de
// opruim-goroutine van de geannuleerde nog loopt. Het opruimen (DELETE van de oude sleutel, die de lege map weghaalt)
// mag de nieuwe upload niet breken en raakt alleen de oude sleutel.
func TestPutStreamAfterCancel(t *testing.T) {
	loc := newDirLocation()
	old := loc.store(true)
	cancelHanging(t, "bucket", old, "servers/u/1.tar.zst")

	type res struct {
		n   int64
		err error
	}
	got := make(chan res, 1)
	go func() {
		st := loc.store(false)
		n, err, handed := putStream(context.Background(), "bucket", st, "servers/u/3.tar.zst", strings.NewReader("nieuwe backup"))
		if handed {
			err = errors.New("handed off without cancel")
		}
		st.Close()
		got <- res{n, err}
	}()
	time.Sleep(50 * time.Millisecond)
	if startedPut(loc, "servers/u/3.tar.zst") {
		t.Fatalf("nieuwe upload begon terwijl de oude nog opruimt: %v", loc.events())
	}
	old.hang <- errors.New("aborted") // de afgebroken upload komt terug; de opruim-goroutine doet zijn DELETE
	r := <-got
	if r.err != nil || r.n != int64(len("nieuwe backup")) {
		t.Fatalf("nieuwe upload: %d %v (%v)", r.n, r.err, loc.events())
	}
	waitClosed(t, old)
	if v, ok := loc.object("servers/u/3.tar.zst"); !ok || v != "nieuwe backup" {
		t.Fatalf("nieuw object weg: %q %v (%v)", v, ok, loc.events())
	}
	if _, ok := loc.object("servers/u/1.tar.zst"); ok {
		t.Fatal("object van de geannuleerde upload staat er nog")
	}
	want := "put servers/u/1.tar.zst|remove servers/u/1.tar.zst|put servers/u/3.tar.zst|stored servers/u/3.tar.zst"
	if got := strings.Join(loc.events(), "|"); got != want {
		t.Fatalf("volgorde %s, verwacht %s", got, want)
	}
}

// TestPutStreamAfterCancelSameKey: dezelfde sleutel opnieuw. De geannuleerde upload komt alsnog af; het opruimen haalt
// dat object weg vóórdat de nieuwe upload begint, nooit het nieuwe object.
func TestPutStreamAfterCancelSameKey(t *testing.T) {
	loc := newDirLocation()
	old := loc.store(true)
	cancelHanging(t, "bucket", old, "mail/x/7/a.tar.zst")
	got := make(chan error, 1)
	go func() {
		st := loc.store(false)
		_, err, _ := putStream(context.Background(), "bucket", st, "mail/x/7/a.tar.zst", strings.NewReader("nieuw"))
		st.Close()
		got <- err
	}()
	time.Sleep(50 * time.Millisecond)
	if strings.Join(loc.events(), "|") != "put mail/x/7/a.tar.zst" {
		t.Fatalf("nieuwe upload begon terwijl de oude nog opruimt: %v", loc.events())
	}
	old.hang <- nil // laat toch afgekomen: het oude object bestaat even
	if err := <-got; err != nil {
		t.Fatalf("nieuwe upload: %v (%v)", err, loc.events())
	}
	waitClosed(t, old)
	if v, ok := loc.object("mail/x/7/a.tar.zst"); !ok || v != "nieuw" {
		t.Fatalf("object %q %v na het opruimen (%v)", v, ok, loc.events())
	}
	want := "put mail/x/7/a.tar.zst|stored mail/x/7/a.tar.zst|remove mail/x/7/a.tar.zst|put mail/x/7/a.tar.zst|stored mail/x/7/a.tar.zst"
	if got := strings.Join(loc.events(), "|"); got != want {
		t.Fatalf("volgorde %s, verwacht %s", got, want)
	}
}

// TestPutStreamOtherLocationNotBlocked: een upload naar een andere locatie wacht niet op het opruimen.
func TestPutStreamOtherLocationNotBlocked(t *testing.T) {
	loc := newDirLocation()
	old := loc.store(true)
	cancelHanging(t, "bucket-a", old, "servers/u/1.tar.zst")
	defer func() { old.hang <- errors.New("aborted"); waitClosed(t, old) }()
	other := newDirLocation()
	done := make(chan error, 1)
	go func() {
		_, err, _ := putStream(context.Background(), "bucket-b", other.store(false), "servers/u/3.tar.zst", strings.NewReader("x"))
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("upload naar een andere locatie wacht op het opruimen")
	}
}

// TestPutStreamWaitCancelled: een nieuwe upload die op het opruimen wacht, is gewoon te annuleren.
func TestPutStreamWaitCancelled(t *testing.T) {
	loc := newDirLocation()
	old := loc.store(true)
	cancelHanging(t, "bucket-w", old, "servers/u/1.tar.zst")
	defer func() { old.hang <- errors.New("aborted"); waitClosed(t, old) }()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err, handed := putStream(ctx, "bucket-w", loc.store(false), "servers/u/3.tar.zst", strings.NewReader("x"))
	if !errors.Is(err, context.DeadlineExceeded) || handed || startedPut(loc, "servers/u/3.tar.zst") {
		t.Fatalf("%v %v %v", err, handed, loc.events())
	}
}

func TestLocationID(t *testing.T) {
	a := S3{Endpoint: "http://127.0.0.1:1", Bucket: "b", SecretKey: "geheim"}
	b := S3{Kind: "s3", Endpoint: "http://127.0.0.1:2", Bucket: "b"}
	if locationID(a) != locationID(b) || strings.Contains(locationID(a), "geheim") {
		t.Fatalf("%q %q", locationID(a), locationID(b))
	}
	if locationID(a) == locationID(S3{Bucket: "c"}) || locationID(S3{Kind: "sftp", Path: "/x"}) == locationID(S3{Kind: "sftp", Path: "/y"}) {
		t.Fatal("verschillende locaties zijn gelijk")
	}
}
