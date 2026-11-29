package proxy

// Compressie op de routes die de daemon zet (klantsites), met dezelfde lijst als de vaste sites
// (deploy/caddy/global.d/encode/compress.caddyfile; houd ze gelijk): zstd, dan gzip, alleen tekstachtige
// types vanaf 1 KiB. Nooit server-sent events (text/event-stream staat niet in de lijst), websockets (101 wordt
// nooit gecodeerd), archieven of afbeeldingen. Een antwoord dat al een Content-Encoding heeft (een site die zelf
// comprimeert) gaat ongewijzigd door. Relay-routes (Upstream.Dial, streams naar een andere node) krijgen het niet:
// de Caddy op die node comprimeert al. Redirects en standaardpagina's ook niet (klein).

// compressibleTypes zijn de Content-Type-patronen die gecomprimeerd worden.
var compressibleTypes = []string{
	"text/html*", "text/css*", "text/plain*", "text/javascript*", "text/xml*", "text/csv*", "text/markdown*", "text/x-component*",
	"application/javascript*", "application/json*", "application/ld+json*", "application/manifest+json*", "application/xml*",
	"application/xhtml+xml*", "application/rss+xml*", "application/atom+xml*", "application/wasm*",
	"image/svg+xml*", "image/x-icon*", "image/vnd.microsoft.icon*", "font/ttf*", "font/otf*", "application/vnd.ms-fontobject*",
}

// encodeHandler is de Caddy-handler "encode" voor een klantroute.
func encodeHandler() map[string]any {
	return map[string]any{
		"handler":        "encode",
		"encodings":      map[string]any{"zstd": map[string]any{}, "gzip": map[string]any{}},
		"prefer":         []string{"zstd", "gzip"},
		"minimum_length": 1024,
		"match":          map[string]any{"headers": map[string][]string{"Content-Type": compressibleTypes}},
	}
}
