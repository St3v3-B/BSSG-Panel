package backup

import (
	"context"
	"io"
	"time"
)

// abandonGrace: zo lang mag een afgebroken upload op de achtergrond nog opruimen (S3: de multipart-upload afbreken;
// SFTP/FTP/SMB: `.part` weghalen) voordat de verbinding met de locatie dichtgaat.
var abandonGrace = 2 * time.Minute

// putStream uploadt r onder key en ruimt na een fout op: er blijft geen (half) object achter.
//
// Is ctx klaar (annuleren) voordat de upload terugkomt, dan keert putStream meteen terug met de fout van ctx en
// handedOff = true: st is dan overgedragen aan een opruim-goroutine en de aanroeper mag st niet meer gebruiken of
// sluiten. Zo hangt een annulering nooit op een locatie die niet (meer) antwoordt: minio breekt een hangende
// multipart-upload zelf af (los van ctx, max. 1 minuut) en een S3-server die niet antwoordt liet de job anders
// minutenlang op "running" staan. De put zelf ziet dezelfde geannuleerde ctx en stopt; de aanroeper moet r daarna
// sluiten (pipe) zodat ook een put die op r wacht loskomt. Een upload die ondanks de annulering toch afkwam (of
// waarvan het antwoord verloren ging) wordt daarna verwijderd; na abandonGrace gaat st dicht, wat hangend
// netwerkverkeer naar SFTP/FTP/SMB afbreekt.
func putStream(ctx context.Context, st store, key string, r io.Reader) (n int64, err error, handedOff bool) {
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
	go func() {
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
			// achter, nooit een object onder key.
		}
		_ = st.Close()
	}()
	return 0, ctx.Err(), true
}
