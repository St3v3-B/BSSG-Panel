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

for (const p of proxies('mail.panel.test')) {
  if (!p.upstreams.some((u) => u.dial === 'panel:3000')) throw new Error('mail site does not proxy to panel:3000');
  const set = req(p).set || {};
  if (JSON.stringify(set['X-Panel-Site']) !== '["webmail"]') throw new Error('mail site does not set X-Panel-Site: webmail');
}
for (const host of ['panel.test', 'node1.test']) {
  for (const p of proxies(host)) {
    if (p.upstreams.some((u) => u.dial === 'phpmyadmin:80')) continue;
    if (!(req(p).delete || []).includes('X-Panel-Site')) throw new Error(host + ' does not delete X-Panel-Site');
  }
}
