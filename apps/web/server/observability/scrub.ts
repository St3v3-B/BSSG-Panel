/**
 * Schrapt persoonsgegevens en geheimen uit foutteksten (foutenoverzicht) en maakt er een stabiele oorzaak van
 * (groeperen). Liever te veel weg dan te weinig: een foutmelding hoeft geen adres of token te bevatten om bruikbaar te zijn.
 */

const RULES: Array<[RegExp, string]> = [
  // Privésleutels en age-sleutels (hele blok).
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private-key]"],
  [/AGE-SECRET-KEY-1[0-9A-Z]+/g, "[secret]"],
  // Discord-webhooks en andere URL's met een geheim in het pad.
  [/https?:\/\/(?:[\w-]+\.)?discord(?:app)?\.com\/api\/webhooks\/\S+/gi, "[webhook]"],
  // Gebruiker/wachtwoord in een URL.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1[redacted]@"],
  // JWT's.
  [/\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g, "[jwt]"],
  // Authorization-headers.
  [/\b(bearer|basic|token)\s+[\w.~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b(authorization|cookie|set-cookie|x-api-key)\s*[:=]\s*[^\s,;]+(?:\s+[^\s,;]+)?/gi, "$1: [redacted]"],
  // sleutel=waarde / sleutel: waarde / "sleutel":"waarde" voor geheime sleutels.
  [/(["']?\b[\w-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|session|signature|sig|credential)s?\b["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&)}\]]+)/gi, "$1[redacted]"],
  // E-mailadressen.
  [/[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]"],
  // IPv4 (met optionele poort) en IPv6.
  [/\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g, "[ip]"],
  [/\[?\b(?:[0-9a-f]{1,4}:){5,7}[0-9a-f]{1,4}\b\]?/gi, "[ip]"],
  [/\[?(?:\b[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*\b)?\]?(?=[\s,;)\]:/]|$)/gi, "[ip]"],
  // Discord-ids (17-20 cijfers).
  [/\b\d{17,20}\b/g, "[id]"],
  // Lange willekeurige reeksen (hex/base64): tokens, hashes, sleutels.
  [/\b[A-Fa-f0-9]{32,}\b/g, "[secret]"],
  [/\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}={0,2}/g, "[secret]"],
];

/** Geschoonde tekst (max `max` tekens). */
export function scrub(text: string, max = 1000): string {
  let s = String(text ?? "");
  for (const [re, to] of RULES) s = s.replace(re, to);
  s = s.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Oorzaak voor het groeperen: geschoond, en wat per voorval verschilt (uuid's, getallen, paden binnen een server,
 * hostnamen) vervangen, zodat "exit code 137" en "exit code 1" wel en twee backups van verschillende servers met
 * dezelfde fout niet uit elkaar vallen.
 */
export function causeOf(text: string): string {
  let s = scrub(text, 2000);
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>");
  s = s.replace(/\bpanel-<uuid>[\w-]*/g, "panel-<uuid>");
  s = s.replace(/\b(?=[a-z0-9-]*[a-z])(?:[a-z0-9-]+\.)+(?:test|com|net|org|nl|io|dev|app|be|de|eu|cloud)\b/gi, "<host>");
  s = s.replace(/(\/[\w.-]+){2,}/g, "<path>");
  s = s.replace(/\b0x[0-9a-f]+\b/gi, "<hex>");
  s = s.replace(/\b\d+(?:\.\d+)?\b/g, "N");
  s = s.trim().toLowerCase();
  return s.length > 300 ? s.slice(0, 300) : s || "(no message)";
}
