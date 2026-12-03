package server

import "testing"

func TestBehindLocalProxy(t *testing.T) {
	m := &Manager{servers: map[string]*Server{"proxy": {}, "a": {}, "b": {}}, proxyNets: map[string][]string{"proxy": {"a"}, "weg": {"b"}}}
	// a: proxy op deze node. b: de proxy staat hier niet (meer). proxy zelf is geen backend.
	for id, want := range map[string]bool{"a": true, "b": false, "proxy": false, "x": false} {
		if got := m.BehindLocalProxy(id); got != want {
			t.Errorf("%s: %v", id, got)
		}
	}
}
