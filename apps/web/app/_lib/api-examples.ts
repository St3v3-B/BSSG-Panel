/** Codevoorbeelden voor de API-pagina, met het eigen paneldomein ingevuld. Nooit met een echte sleutel. */

export type ExampleLang = "curl" | "python" | "js";

export const EXAMPLE_LANGS: Array<{ id: ExampleLang; label: string }> = [
  { id: "curl", label: "curl" },
  { id: "python", label: "Python" },
  { id: "js", label: "JavaScript" },
];

/** Basis-URL van de REST-API bij een origin (zonder slash aan het eind). */
export const apiBase = (origin: string) => `${origin.replace(/\/+$/, "")}/api/v1`;

export interface QuickstartOpts {
  /** Uuid van een echte server van de gebruiker; leeg = plaatshouder `<uuid>` (curl) of de eerste server (scripts). */
  uuid?: string | null;
  /** Rechten van de gebruiker op die server; weggelaten = alles (algemene voorbeelden). */
  permissions?: readonly string[] | null;
}

/**
 * Een kort script: servers ophalen en, als de rechten het toelaten, verbruik opvragen, herstarten en een bestand
 * schrijven. Bevat nooit een echte sleutel: altijd `$PANEL_KEY` (of de omgevingsvariabele PANEL_KEY).
 */
export function quickstart(origin: string, lang: ExampleLang, opts: QuickstartOpts = {}): string {
  const base = apiBase(origin);
  const has = (p: string) => !opts.permissions || opts.permissions.includes(p);
  const uuid = opts.uuid ?? null;
  const u = uuid ?? "<uuid>";
  const lines: string[] = [];
  switch (lang) {
    case "curl":
      lines.push(`export PANEL_KEY="<your API key>"`, ``, `# your servers`, `curl -s -H "Authorization: Bearer $PANEL_KEY" ${base}/servers`);
      if (has("console.read")) lines.push(``, `# current usage`, `curl -s -H "Authorization: Bearer $PANEL_KEY" ${base}/servers/${u}/stats`);
      if (has("power"))
        lines.push(``, `# restart the server`, `curl -s -X POST -H "Authorization: Bearer $PANEL_KEY" -H "Content-Type: application/json" \\`, `  -d '{"action":"restart"}' ${base}/servers/${u}/power`);
      if (has("files.write"))
        lines.push(``, `# upload a text file (the body is the content)`, `curl -s -X PUT -H "Authorization: Bearer $PANEL_KEY" --data-binary @index.html \\`, `  "${base}/servers/${u}/files/contents?path=/public/index.html"`);
      return lines.join("\n");
    case "python":
      lines.push(`import os, requests`, ``, `BASE = "${base}"`, `s = requests.Session()`, `s.headers["Authorization"] = f"Bearer {os.environ['PANEL_KEY']}"`, ``, `servers = s.get(f"{BASE}/servers").json()`);
      lines.push(uuid ? `uuid = "${uuid}"` : `uuid = servers[0]["uuid"]`);
      if (has("console.read")) lines.push(`print(s.get(f"{BASE}/servers/{uuid}/stats").json())`);
      if (has("power")) lines.push(`s.post(f"{BASE}/servers/{uuid}/power", json={"action": "restart"}).raise_for_status()`);
      if (has("files.write")) lines.push(`s.put(f"{BASE}/servers/{uuid}/files/contents", params={"path": "/public/index.html"},`, `      data=open("index.html", "rb")).raise_for_status()`);
      return lines.join("\n");
    case "js":
      lines.push(`const BASE = "${base}";`, `const headers = { Authorization: \`Bearer \${process.env.PANEL_KEY}\` };`, ``, `const servers = await (await fetch(\`\${BASE}/servers\`, { headers })).json();`);
      lines.push(uuid ? `const uuid = "${uuid}";` : `const uuid = servers[0].uuid;`);
      if (has("console.read")) lines.push(`console.log(await (await fetch(\`\${BASE}/servers/\${uuid}/stats\`, { headers })).json());`);
      if (has("power"))
        lines.push(`await fetch(\`\${BASE}/servers/\${uuid}/power\`, {`, `  method: "POST",`, `  headers: { ...headers, "Content-Type": "application/json" },`, `  body: JSON.stringify({ action: "restart" }),`, `});`);
      return lines.join("\n");
  }
}

/** curl-voorbeeld voor één endpoint. */
export function curlFor(origin: string, method: string, path: string, opts: { query?: string[]; jsonBody?: boolean; textBody?: boolean } = {}): string {
  const q = opts.query?.length ? `?${opts.query.map((k) => `${k}=/`).join("&")}` : "";
  const url = `${apiBase(origin)}${path}${q}`;
  const parts = [`curl -s`];
  if (method !== "GET") parts.push(`-X ${method}`);
  parts.push(`-H "Authorization: Bearer $PANEL_KEY"`);
  if (opts.jsonBody) parts.push(`-H "Content-Type: application/json" -d '{…}'`);
  if (opts.textBody) parts.push(`--data-binary @file.txt`);
  parts.push(q ? `"${url}"` : url);
  return parts.join(" ");
}
