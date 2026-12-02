package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestNodeCheck(t *testing.T) {
	h := metricsAPI(t, false)
	nonce := "abcdefghijklmnop0123"
	rr := httptest.NewRecorder()
	// Zonder token: het pad is publiek.
	h.ServeHTTP(rr, httptest.NewRequest("GET", NodeCheckPath+nonce, nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rr.Code, rr.Body.String())
	}
	var out struct{ Service, Proof string }
	if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	// Vaste waarde: het panel (join-checks.ts) rekent hetzelfde uit.
	if out.Service != "panel-daemon" || out.Proof != NodeCheckProof("tok", nonce) || len(out.Proof) != 64 {
		t.Fatalf("antwoord %+v", out)
	}
	if out.Proof != "4827899144dd820350cd6c101aa33d7e8c23dd3618cc69800ec68692663d6bd7" { // ook in join-checks.test.ts
		t.Fatalf("proof %s", out.Proof)
	}
	if NodeCheckProof("tok", nonce) == NodeCheckProof("other", nonce) {
		t.Fatal("proof hangt niet af van het token")
	}
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest("GET", NodeCheckPath+"kort", nil))
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("korte nonce: %d", rr.Code)
	}
}
