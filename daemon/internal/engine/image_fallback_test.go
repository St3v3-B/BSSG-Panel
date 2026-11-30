package engine

import "testing"

func TestFallbackImage(t *testing.T) {
	cases := map[string]string{
		"ghcr.io/harbor-panel/harbor-php:8.3":         "ghcr.io/st3v3-b/harbor-php:8.3",
		"ghcr.io/harbor-panel/harbor-php:8.4":         "ghcr.io/st3v3-b/harbor-php:8.4",
		"ghcr.io/harbor-panel/harbor-php:":            "",
		"ghcr.io/harbor-panel/harbor-php@sha256:abcd": "",
		"ghcr.io/harbor-panel/harbor-php:8.3/x":       "",
		"ghcr.io/harbor-panel/harbor-panel-web:0.9.2": "",
		"ghcr.io/st3v3-b/harbor-php:8.3":              "",
		"ghcr.io/other/harbor-php:8.3":                "",
		"serversideup/php:8.3-fpm-nginx-alpine":       "",
	}
	for in, want := range cases {
		if got := FallbackImage(in); got != want {
			t.Errorf("FallbackImage(%q) = %q, want %q", in, got, want)
		}
	}
}
