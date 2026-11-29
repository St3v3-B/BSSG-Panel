// Checks the adapted Caddy JSON (caddy adapt of deploy/caddy/Caddyfile with MAIL_CADDY=on) for deploy/test.sh:
// the mail site proxies to panel:3000 and sets X-Panel-Site: webmail; the panel and node sites delete an incoming
// X-Panel-Site (so a client can never pose as the webmail site). Usage: node caddy-headers.cjs <adapted.json>
'use strict';
const cfg = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8'));
const routes = cfg.apps.http.servers.panel.routes;

function proxies(host) {
  const r = routes.find((x) => (x.match || []).some((m) => (m.host || []).includes(host)));
  if (!r) throw new Error('no route for ' + host);
  const out = [];
  const walk = (handlers) => {
    for (const h of handlers || []) {
      if (h.handler === 'reverse_proxy') out.push(h);
      for (const sub of h.routes || []) walk(sub.handle);
    }
  };
  walk(r.handle);
  if (!out.length) throw new Error('no reverse_proxy for ' + host);
  return out;
}
const req = (p) => (p.headers && p.headers.request) || {};

// Mail site: the webmail proxy sets X-Panel-Site: webmail; /dav/ has a forward_auth to the panel with X-Panel-Site: dav
// and a proxy to Radicale that drops X-Panel-Site and Authorization (Radicale only gets X-Remote-User from the auth).
let webmail = 0, dav = 0, radicale = 0;
for (const p of proxies('mail.panel.test')) {
  const set = req(p).set || {};
  if (p.upstreams.some((u) => u.dial === 'radicale:5232')) {
    const del = req(p).delete || [];
    if (!del.includes('X-Panel-Site') || !del.includes('Authorization')) throw new Error('the Radicale proxy keeps X-Panel-Site or Authorization');
    radicale++;
    continue;
  }
  if (!p.upstreams.some((u) => u.dial === 'panel:3000')) throw new Error('mail site proxies somewhere else than panel:3000 or radicale:5232');
  const v = JSON.stringify(set['X-Panel-Site']);
  if (v === '["webmail"]') webmail++;
  else if (v === '["dav"]') dav++;
  else throw new Error('mail site does not set X-Panel-Site: webmail (or dav for the forward_auth)');
}
if (webmail !== 1 || dav !== 1 || radicale !== 1) throw new Error(`mail site: expected one webmail, one dav-auth and one Radicale proxy (got ${webmail}/${dav}/${radicale})`);
for (const host of ['panel.test', 'node1.test']) {
  for (const p of proxies(host)) {
    if (p.upstreams.some((u) => u.dial === 'phpmyadmin:80')) continue;
    if (!(req(p).delete || []).includes('X-Panel-Site')) throw new Error(host + ' does not delete X-Panel-Site');
  }
}
