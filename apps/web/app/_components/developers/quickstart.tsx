"use client";
/** Tabblad Snel starten: authenticatie, stappen, voorbeelden voor een eigen server en "probeer het". */
import { BookOpen, KeyRound, Play } from "lucide-react";
import { useMemo, useState } from "react";
import { CopyButton } from "@/app/_components/copy-button";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { apiBase, EXAMPLE_LANGS, quickstart, type ExampleLang } from "@/app/_lib/api-examples";
import { useT } from "@/app/_lib/i18n";
import { CodeBlock } from "./code-block";
import { MethodBadge } from "./api-docs";
import { groupEndpoints, visibleGroups, type ApiAccess, type OpenApiDoc } from "./openapi-doc";
import { TryIt, TryKeyInput } from "./try-it";
import type { ApiServer } from "./use-api-context";

export function Quickstart({
  origin,
  servers,
  doc,
  access,
  apiKey,
  onApiKey,
  onKeys,
}: {
  origin: string;
  servers: ApiServer[] | null;
  doc: OpenApiDoc | null;
  access: ApiAccess;
  apiKey: string;
  onApiKey: (v: string) => void;
  onKeys: () => void;
}) {
  const t = useT();
  const d = t.devaccess.developers;
  const q = t.devaccess.hub.quickstart;
  const [lang, setLang] = useState<ExampleLang>("curl");
  const [picked, setPicked] = useState<string | null>(null);
  const base = origin ? apiBase(origin) : "";
  const current = servers?.find((s) => s.server.uuid === picked) ?? servers?.[0] ?? null;
  const example = origin ? quickstart(origin, lang, current ? { uuid: current.server.uuid, permissions: current.permissions ?? [] } : {}) : "";

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <KeyRound className="size-5 text-muted-foreground" aria-hidden /> {d.authTitle}
          </CardTitle>
          <CardDescription>{d.authText}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-[8rem_1fr] sm:items-center">
            <span className="text-xs text-muted-foreground">{d.baseUrl}</span>
            <div className="flex min-w-0 items-center gap-1 rounded-md border border-border bg-muted/30 px-3 py-1.5">
              <code className="min-w-0 flex-1 break-all font-mono text-sm" data-testid="api-base-url">
                {base}
              </code>
              <CopyButton value={base} label={d.baseUrl} />
            </div>
            <span className="text-xs text-muted-foreground">Header</span>
            <code className="break-all font-mono text-sm">Authorization: Bearer $PANEL_KEY</code>
          </div>
          <div>
            <div className="mb-1 text-sm font-medium">{q.stepsTitle}</div>
            <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
              <li>{q.step1}</li>
              <li>{q.step2}</li>
              <li>{q.step3}</li>
            </ol>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={onKeys}>
              <KeyRound /> {q.toKeys}
            </Button>
            <Button asChild size="sm" variant="outline">
              <a href="/api/v1/openapi.json" target="_blank" rel="noreferrer" data-testid="openapi-link">
                <BookOpen /> {d.spec}
              </a>
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{d.examples}</CardTitle>
          <CardDescription>{q.placeholderNote}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex gap-1" role="tablist" aria-label={d.examples}>
              {EXAMPLE_LANGS.map((l) => (
                <Button key={l.id} role="tab" aria-selected={lang === l.id} size="sm" variant={lang === l.id ? "secondary" : "ghost"} onClick={() => setLang(l.id)}>
                  {l.label}
                </Button>
              ))}
            </div>
            {servers && servers.length > 0 && (
              <div className="w-full space-y-1 sm:w-64">
                <Label htmlFor="api-example-server" className="text-xs">
                  {q.examplesFor}
                </Label>
                <Select id="api-example-server" value={current?.server.uuid ?? ""} onChange={(e) => setPicked(e.target.value)} data-testid="api-example-server">
                  {servers.map((s) => (
                    <option key={s.server.uuid} value={s.server.uuid}>
                      {s.server.name} ({s.server.shortId})
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>
          {servers && servers.length === 0 && <p className="text-xs text-muted-foreground">{q.noServers}</p>}
          {current && !current.server.isOwner && <p className="text-xs text-muted-foreground">{q.limitedNote}</p>}
          {example && <CodeBlock testId="api-example">{example}</CodeBlock>}
        </CardContent>
      </Card>

      <TryConsole doc={doc} access={access} apiKey={apiKey} onApiKey={onApiKey} defaultUuid={current?.server.uuid ?? null} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{d.rateTitle}</CardTitle>
          <CardDescription>{d.rateText}</CardDescription>
        </CardHeader>
      </Card>
    </div>
  );
}

/** Alle GET-endpoints die de gebruiker mag, in één keuzelijst, met de gedeelde geplakte sleutel. */
function TryConsole({ doc, access, apiKey, onApiKey, defaultUuid }: { doc: OpenApiDoc | null; access: ApiAccess; apiKey: string; onApiKey: (v: string) => void; defaultUuid: string | null }) {
  const t = useT();
  const h = t.devaccess.hub.tryIt;
  const gets = useMemo(() => (doc ? visibleGroups(groupEndpoints(doc), access).groups.flatMap((g) => g.endpoints).filter((e) => e.method === "GET") : []), [doc, access]);
  const [op, setOp] = useState<string | null>(null);
  const e = gets.find((x) => x.op.operationId === op) ?? gets.find((x) => x.op.operationId === "listServers") ?? gets[0];
  return (
    <Card data-testid="try-console">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Play className="size-5 text-muted-foreground" aria-hidden /> {h.title}
        </CardTitle>
        <CardDescription>{h.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-full space-y-1 sm:w-80">
            <Label htmlFor="try-endpoint" className="text-xs">
              {h.endpoint}
            </Label>
            <Select id="try-endpoint" value={e?.op.operationId ?? ""} onChange={(ev) => setOp(ev.target.value)} className="font-mono">
              {gets.map((x) => (
                <option key={x.op.operationId} value={x.op.operationId}>
                  GET {x.path}
                </option>
              ))}
            </Select>
          </div>
          <TryKeyInput id="try-console-key" value={apiKey} onChange={onApiKey} />
        </div>
        {e && (
          <div className="space-y-2">
            <div className="flex min-w-0 items-center gap-2">
              <MethodBadge method={e.method} />
              <code className="min-w-0 break-all font-mono text-sm">{e.path}</code>
            </div>
            {/* key: nieuwe velden per endpoint; de server-uuid alvast invullen */}
            <TryIt key={`${e.op.operationId}-${defaultUuid}`} e={e} apiKey={apiKey} idPrefix="try-console" initial={defaultUuid ? { uuid: defaultUuid } : undefined} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
