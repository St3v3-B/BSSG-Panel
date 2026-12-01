package backup

import (
	"context"
	"io"
	"sync"
	"time"
)

// abandonGrace: zo lang mag een afgebroken upload op de achtergrond nog opruimen (S3: de multipart-upload afbreken;
// SFTP/FTP/SMB: `.part` weghalen) voordat de verbinding met de locatie dichtgaat.
var abandonGrace = 2 * time.Minute

// locationID is de opruimgroep van een locatie (zonder geheimen): de bucket (S3) of de map (SFTP/FTP/SMB), bewust zonder
// endpoint of host, want hetzelfde doel kan onder meerdere namen bereikbaar zijn (proxy, IP-adres, alias).
func locationID(c S3) string {
	if c.IsS3() {
		return "s3\x00" + c.Bucket
	}
	return c.Kind + "\x00" + c.Share + "\x00" + c.Path
}

// cleanups telt per locatie de afgebroken uploads die nog op de achtergrond opruimen. Een nieuwe upload naar dezelfde
// locatie begint pas als die klaar zijn: het opruimen (minio breekt de multipart-upload af, daarna DELETE van het
// object, of SFTP/FTP/SMB die `.part` weghalen) mag een nieuwere upload niet raken. Een S3-dienst die mappen nabootst
// (rclone serve s3, MinIO op een bestandssysteem) haalt bij DELETE of afbreken de lege map weg, ook als een nieuwe
// multipart-upload daar net zijn tijdelijke bestand wil maken; en bij een hergebruikte sleutel zou de DELETE het nieuwe
// object weghalen. Normaal duurt het opruimen milliseconden; hangt de oude locatie, dan hoogstens abandonGrace + 30 s.
var cleanups = struct {
	mu   sync.Mutex
	busy map[string]*cleanupSet
}{busy: map[string]*cleanupSet{}}

type cleanupSet struct {
	n    int
	idle chan struct{} // dicht als n weer 0 is
}

// beginCleanup meldt een opruimende upload voor loc aan; de teruggegeven functie meldt hem af.
func beginCleanup(loc string) (end func()) {
	cleanups.mu.Lock()
	set := cleanups.busy[loc]
	if set == nil {
		set = &cleanupSet{idle: make(chan struct{})}
		cleanups.busy[loc] = set
	}
	set.n++
	cleanups.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			cleanups.mu.Lock()
			set.n--
			if set.n == 0 {
				delete(cleanups.busy, loc)
				close(set.idle)
			}
			cleanups.mu.Unlock()
		})
	}
}

// waitCleanups wacht tot er voor loc niets meer opruimt (of ctx klaar is).
func waitCleanups(ctx context.Context, loc string) error {
	for {
		cleanups.mu.Lock()
		set := cleanups.busy[loc]
		cleanups.mu.Unlock()
		if set == nil {
			return nil
		}
		select {
		case <-set.idle:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// putStream uploadt r onder key en ruimt na een fout op: er blijft geen (half) object achter. loc is locationID van
// de locatie van st.
//
// Is ctx klaar (annuleren) voordat de upload terugkomt, dan keert putStream meteen terug met de fout van ctx en
// handedOff = true: st is dan overgedragen aan een opruim-goroutine en de aanroeper mag st niet meer gebruiken of
// sluiten. Zo hangt een annulering nooit op een locatie die niet (meer) antwoordt: minio breekt een hangende
// multipart-upload zelf af (los van ctx, max. 1 minuut) en een S3-server die niet antwoordt liet de job anders
// minutenlang op "running" staan. De put zelf ziet dezelfde geannuleerde ctx en stopt; de aanroeper moet r daarna
// sluiten (pipe) zodat ook een put die op r wacht loskomt. Een upload die ondanks de annulering toch afkwam (of
// waarvan het antwoord verloren ging) wordt daarna verwijderd; na abandonGrace gaat st dicht, wat hangend
// netwerkverkeer naar SFTP/FTP/SMB afbreekt.
//
// De opruim-goroutine raakt alleen zijn eigen st (eigen verbinding) en key. Zolang hij loopt, wacht een nieuwe
// putStream naar dezelfde loc (zie cleanups), zodat het opruimen nooit een nieuwere upload of zijn object treft.
func putStream(ctx context.Context, loc string, st store, key string, r io.Reader) (n int64, err error, handedOff bool) {
	if err := waitCleanups(ctx, loc); err != nil {
		return 0, err, false
	}
	type result struct {
		n   int64
		err error
	}
	grace := abandonGrace
	done := make(chan result, 1)
	go func() {
		n, err := st.put(ctx, key, r)
		done <- result{n, err}
	}()
	select {
	case res := <-done:
		if res.err == nil || ctx.Err() == nil {
			if res.err != nil {
				_ = st.remove(context.Background(), key)
			}
			return res.n, res.err, false
		}
		// Mislukt door de annulering: opruimen op de achtergrond (de locatie antwoordt misschien niet).
		done <- res
	case <-ctx.Done():
		select {
		case res := <-done:
			if res.err == nil {
				return res.n, nil, false // net op tijd klaar: niet weggooien
			}
			done <- res
		default:
		}
	}
	end := beginCleanup(loc)
	go func() {
		defer end()
		t := time.NewTimer(grace)
		defer t.Stop()
		select {
		case <-done:
			// Ook na een fout: bij S3 kan de laatste stap gelukt zijn terwijl het antwoord verloren ging.
			rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			_ = st.remove(rctx, key)
			cancel()
		case <-t.C:
			// Hangt nog: verbinding dicht. De put geeft dan een fout en laat (bij SFTP/FTP/SMB) hooguit een `.part`
			// achter, nooit een object onder key. Even op die fout wachten: pas daarna is key echt vrij.
			_ = st.Close()
			select {
			case <-done:
			case <-time.After(30 * time.Second):
			}
			return
		}
		_ = st.Close()
	}()
	return 0, ctx.Err(), true
}
