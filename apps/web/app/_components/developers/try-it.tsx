"use client";
/**
 * "Probeer het": alleen GET, alleen naar /api/v1 van dit panel, alleen met een sleutel die de gebruiker plakt.
 * De sleutel staat alleen in React-state (nooit in localStorage, de URL of cookies) en cookies gaan niet mee.
 */
import { Play } from "lucide-react";
import { useState } from "react";
import { Button } from "@/app/_components/ui/button";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Spinner } from "@/app/_components/ui/spinner";
import { useT } from "@/app/_lib/i18n";
import { CodeBlock } from "./code-block";
import type { Endpoint } from "./openapi-doc";

export const TRY_PREFIX = "/api/v1";

export type TryPlan = { ok: true; url: string } | { ok: false; reason: "method" | "path" | "key" };

/**
 * Bouwt de URL voor een probeerverzoek, of weigert: andere methodes dan GET, paden buiten /api/v1 van dit panel
 * (absolute URL's, `//host`, `..`) en een lege sleutel.
 */
export function planTry(method: string, path: string, values: Record<string, string>, key: string, params: Endpoint["op"]["parameters"] = []): TryPlan {
  if (method.toUpperCase() !== "GET") return { ok: false, reason: "method" };
  if (!path.startsWith("/") || path.startsWith("//") || /[\\:]|\.\./.test(path)) return { ok: false, reason: "path" };
  if (!key.trim()) return { ok: false, reason: "key" };
  let p = path;
  const qs = new URLSearchParams();
  for (const param of params ?? []) {
    const v = values[param.name] ?? (param.name === "path" ? "/" : "");
    if (param.in === "path") p = p.replace(`{${param.name}}`, encodeURIComponent(v));
    else if (v) qs.set(param.name, v);
  }
  return { ok: true, url: `${TRY_PREFIX}${p}${qs.size ? `?${qs}` : ""}` };
}

/** Voert een plan uit: relatieve URL (dus altijd dit panel), zonder cookies, zonder cache. */
export async function sendTry(plan: TryPlan & { ok: true }, key: string): Promise<{ status: number; body: string }> {
  try {
    const r = await fetch(plan.url, { method: "GET", headers: { authorization: `Bearer ${key.trim()}` }, credentials: "omit", cache: "no-store", redirect: "error" });
    const text = await r.text();
    let pretty = text;
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* geen JSON */
    }
    return { status: r.status, body: pretty };
  } catch (err) {
    return { status: 0, body: String(err) };
  }
}

/** Invoervelden voor de parameters van één endpoint + versturen. */
export function TryIt({ e, apiKey, idPrefix, initial }: { e: Endpoint; apiKey: string; idPrefix: string; initial?: Record<string, string> }) {
  const t = useT();
  const d = t.devaccess.developers;
  const h = t.devaccess.hub.tryIt;
  const params = e.op.parameters ?? [];
  const [values, setValues] = useState<Record<string, string>>(() => ({ ...initial }));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ status: number; body: string } | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const send = async () => {
    const plan = planTry(e.method, e.path, values, apiKey, params);
    if (!plan.ok) {
      setRefused(plan.reason === "key" ? h.needKey : h.rejected);
      return;
    }
    setRefused(null);
    setBusy(true);
    setResult(await sendTry(plan, apiKey));
    setBusy(false);
  };
  return (
    <div className="space-y-2 rounded-md border border-dashed border-border p-3" data-testid="try-it">
      <p className="text-xs text-muted-foreground">{d.tryHint}</p>
      <div className="flex flex-wrap items-end gap-2">
        {params.map((p) => (
          <div key={p.name} className="min-w-0 flex-1 basis-40 space-y-1">
            <Label htmlFor={`${idPrefix}-${p.name}`} className="font-mono text-xs">
              {p.name}
            </Label>
            <Input
              id={`${idPrefix}-${p.name}`}
              value={values[p.name] ?? ""}
              placeholder={p.name === "path" ? "/" : p.name}
              onChange={(ev) => setValues((v) => ({ ...v, [p.name]: ev.target.value }))}
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        ))}
        <Button size="sm" onClick={send} disabled={!apiKey.trim() || busy || e.method !== "GET"} data-testid="try-send">
          {busy ? <Spinner /> : <Play />} {d.trySend}
        </Button>
      </div>
      {!apiKey.trim() && <p className="text-xs text-muted-foreground">{h.needKey}</p>}
      {refused && (
        <p className="text-xs text-destructive" role="alert">
          {refused}
        </p>
      )}
      {result && (
        <div className="space-y-1" aria-live="polite">
          <div className="text-xs font-medium text-muted-foreground">{d.tryResult(result.status)}</div>
          <CodeBlock>{result.body}</CodeBlock>
        </div>
      )}
    </div>
  );
}

/** Het veld voor de geplakte sleutel (gedeeld door de hele pagina, alleen in het geheugen). */
export function TryKeyInput({ value, onChange, id }: { value: string; onChange: (v: string) => void; id: string }) {
  const h = useT().devaccess.hub.tryIt;
  return (
    <div className="w-full space-y-1 sm:w-80">
      <Label htmlFor={id} className="text-xs">
        {h.keyLabel}
      </Label>
      <div className="flex gap-1">
        <Input id={id} type="password" autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true" value={value} onChange={(e) => onChange(e.target.value)} placeholder="…" />
        {value && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange("")}>
            {h.clear}
          </Button>
        )}
      </div>
    </div>
  );
}
