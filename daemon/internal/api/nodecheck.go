package api

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"regexp"
)

// NodeCheckPath is het publieke controlepad van de join-wizard: GET /.well-known/panel-node/{nonce}.
//
// Het panel (en join.sh) vraagt het op via http(s)://<node-domein>, dus langs DNS, Nginx Proxy Manager of de relay en
// Caddy. Het antwoord bewijst dat het verzoek bij déze daemon uitkomt: proof = hex(HMAC-SHA256(NODE_TOKEN,
// "panel-node:"+nonce)). Zonder het token valt er niets uit af te leiden; het pad werkt zonder node-token.
const NodeCheckPath = "/.well-known/panel-node/"

var nonceRe = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// NodeCheckProof is het bewijs voor een nonce.
func NodeCheckProof(token, nonce string) string {
	m := hmac.New(sha256.New, []byte(token))
	m.Write([]byte("panel-node:" + nonce))
	return hex.EncodeToString(m.Sum(nil))
}

func (a *API) nodeCheck(w http.ResponseWriter, r *http.Request) {
	nonce := r.PathValue("nonce")
	if !nonceRe.MatchString(nonce) {
		writeErr(w, http.StatusBadRequest, "bad_request", "nonce must be 16-64 characters [A-Za-z0-9_-]")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]string{"service": "panel-daemon", "proof": NodeCheckProof(a.opt.NodeToken, nonce)})
}
