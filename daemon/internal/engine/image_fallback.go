package engine

import "strings"

// Overstap naar de GitHub-organisatie harbor-panel (docs/development.md, "Move to the harbor-panel organisation"):
// de webtemplates noemen ghcr.io/harbor-panel/harbor-php:<versie>, maar die bestaat pas na de eerste
// php-images-run in de organisatie. Tot dan (en als die naam niet bereikbaar is) haalt de daemon dezelfde tag
// onder de vorige naam ghcr.io/st3v3-b/harbor-php en tagt hem lokaal met de gevraagde naam, zodat sites blijven
// installeren en starten. TODO: verwijderen na 1.0.
var imageFallbacks = []struct{ from, to string }{
	{"ghcr.io/harbor-panel/harbor-php:", "ghcr.io/st3v3-b/harbor-php:"},
}

// FallbackImage geeft de ref onder de vorige naam voor ref, of "" als er geen is.
func FallbackImage(ref string) string {
	for _, f := range imageFallbacks {
		if tag, ok := strings.CutPrefix(ref, f.from); ok && tag != "" && !strings.ContainsAny(tag, "/@:") {
			return f.to + tag
		}
	}
	return ""
}
