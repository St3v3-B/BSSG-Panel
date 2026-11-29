"use client";
/** Tabblad Documentatie van de API-pagina: navigatie per onderdeel, zoeken, alleen wat deze gebruiker mag. */
import { ChevronRight, Info, Search, ShieldAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge } from "@/app/_components/ui/badge";
import { Input } from "@/app/_components/ui/input";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { curlFor } from "@/app/_lib/api-examples";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./code-block";
import { groupEndpoints, schemaSketch, searchGroups, visibleGroups, type ApiAccess, type Endpoint, type OpenApiDoc } from "./openapi-doc";
import { TryIt, TryKeyInput } from "./try-it";

export { groupEndpoints, schemaSketch, type Endpoint, type OpenApiDoc } from "./openapi-doc";

const METHOD_STYLE: Record<string, string> = {
  GET: "bg-info/15 text-info",
  POST: "bg-success/15 text-success",
  PUT: "bg-warning/15 text-warning",
  DELETE: "bg-destructive/15 text-destructive",
};

export function MethodBadge({ method }: { method: string }) {
  return <span className={cn("w-14 shrink-0 rounded px-1.5 py-0.5 text-center font-mono text-xs font-semibold", METHOD_STYLE[method])}>{method}</span>;
}

const tagId = (tag: string) => `api-tag-${tag}`;

export function ApiDocs({ doc, error, access, origin, apiKey, onApiKey }: { doc: OpenApiDoc | null; error: boolean; access: ApiAccess; origin: string; apiKey: string; onApiKey: (v: string) => void }) {
  const t = useT();
  const d = t.devaccess.developers;
  const h = t.devaccess.hub.docs;
  const [query, setQuery] = useState("");
  const summaryOf = (e: Endpoint) => (d.ops as Record<string, string>)[e.op.operationId] ?? e.op.summary;
  const tagName = (tag: string) => (d.tags as Record<string, string>)[tag] ?? tag;
  const { groups, hidden } = useMemo(() => (doc ? visibleGroups(groupEndpoints(doc), access) : { groups: [], hidden: { permission: 0, feature: 0 } }), [doc, access]);
  const found = searchGroups(groups, query, summaryOf);
  const total = found.reduce((n, g) => n + g.endpoints.length, 0);

  if (error) return <p className="text-sm text-destructive">{d.loadError}</p>;
  if (!doc) return <Skeleton className="h-40 rounded-xl" aria-label={d.loading} />;

  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-[12rem_1fr]">
      <nav aria-label={h.sections} className="min-w-0 lg:sticky lg:top-20 lg:self-start">
        <div className="mb-2 hidden text-xs font-medium uppercase tracking-wide text-muted-foreground lg:block">{h.sections}</div>
        <ul className="scrollbar-none -mx-4 flex gap-1 overflow-x-auto px-4 lg:mx-0 lg:flex-col lg:px-0" data-testid="api-doc-nav">
          {found.map((g) => (
            <li key={g.tag}>
              <button
                type="button"
                className="inline-flex min-h-9 w-full items-center justify-between gap-2 whitespace-nowrap rounded-md px-2.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() => document.getElementById(tagId(g.tag))?.scrollIntoView?.({ behavior: "smooth", block: "start" })}
              >
                {tagName(g.tag)}
                <span className="text-xs tabular-nums">{g.endpoints.length}</span>
              </button>
            </li>
          ))}
        </ul>
      </nav>

      <section className="min-w-0 space-y-4" aria-label={d.endpoints}>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="w-full space-y-1 sm:max-w-xs sm:flex-1">
            <label htmlFor="api-doc-search" className="text-xs text-muted-foreground">
              {h.search}
            </label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input id="api-doc-search" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={h.searchPlaceholder} className="pl-8" />
            </div>
          </div>
          <TryKeyInput id="try-key" value={apiKey} onChange={onApiKey} />
        </div>
        <p className="text-xs text-muted-foreground" aria-live="polite" data-testid="api-doc-count">
          {h.count(total)}
        </p>
        {(hidden.permission > 0 || hidden.feature > 0) && (
          <div className="flex gap-2 rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground" data-testid="api-doc-hidden">
            <Info className="size-4 shrink-0" aria-hidden />
            <div className="space-y-0.5">
              {hidden.permission > 0 && <p>{h.hiddenPerm(hidden.permission)}</p>}
              {hidden.feature > 0 && <p>{h.hiddenFeature(hidden.feature)}</p>}
            </div>
          </div>
        )}
        {found.length === 0 ? (
          <p className="text-sm text-muted-foreground">{h.noResults}</p>
        ) : (
          found.map((g) => (
            <div key={g.tag} id={tagId(g.tag)} className="scroll-mt-20 space-y-2">
              <h3 className="text-sm font-medium text-muted-foreground">{tagName(g.tag)}</h3>
              {g.endpoints.map((e) => (
                <EndpointCard key={`${e.method} ${e.path}`} e={e} origin={origin} apiKey={apiKey} summary={summaryOf(e)} />
              ))}
            </div>
          ))
        )}
      </section>
    </div>
  );
}

function EndpointCard({ e, origin, apiKey, summary }: { e: Endpoint; origin: string; apiKey: string; summary: string }) {
  const t = useT();
  const d = t.devaccess.developers;
  const params = e.op.parameters ?? [];
  const body = e.op.requestBody?.content;
  const okStatus = Object.keys(e.op.responses).find((s) => s.startsWith("2")) ?? "200";
  const out = e.op.responses[okStatus]?.content?.["application/json"]?.schema;
  const perm = e.op["x-permission"];
  return (
    <details className="group min-w-0 rounded-lg border border-border bg-card" data-testid="api-endpoint" data-operation={e.op.operationId}>
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden />
        <MethodBadge method={e.method} />
        <code className="min-w-0 break-all font-mono text-sm">{e.path}</code>
        {e.op["x-admin"] && (
          <Badge variant="warning" data-testid="api-admin-badge">
            <ShieldAlert className="size-3" aria-hidden /> {t.devaccess.hub.docs.adminOnly}
          </Badge>
        )}
        <span className="w-full text-sm text-muted-foreground sm:ml-auto sm:w-auto">{summary}</span>
      </summary>
      <div className="space-y-3 border-t border-border p-3">
        <Badge variant="outline" className="font-normal">
          {perm ? d.permission(perm) : d.anyAccess}
        </Badge>
        {params.length > 0 && (
          <div className="space-y-1">
            <div className="text-xs font-medium text-muted-foreground">{d.params}</div>
            <ul className="space-y-1 text-sm">
              {params.map((p) => (
                <li key={`${p.in}-${p.name}`} className="flex flex-wrap items-baseline gap-x-2">
                  <code className="font-mono">{p.name}</code>
                  <span className="text-xs text-muted-foreground">
                    {p.in} · {String(schemaSketch(p.schema))}
                    {p.required ? ` · ${d.required}` : ""}
                  </span>
                  {p.description && <span className="text-xs text-muted-foreground">{p.description}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {body && (
          <div className="space-y-1">
            <div className="text-xs font-medium text-muted-foreground">
              {d.body} ({Object.keys(body)[0]})
            </div>
            <CodeBlock>{body["application/json"] ? JSON.stringify(schemaSketch(body["application/json"].schema), null, 2) : "<text>"}</CodeBlock>
          </div>
        )}
        {out && (
          <div className="space-y-1">
            <div className="text-xs font-medium text-muted-foreground">
              {d.response} ({okStatus})
            </div>
            <CodeBlock>{JSON.stringify(schemaSketch(out), null, 2)}</CodeBlock>
          </div>
        )}
        {origin && (
          <CodeBlock>
            {curlFor(origin, e.method, e.path, {
              query: params.filter((p) => p.in === "query").map((p) => p.name),
              jsonBody: !!body?.["application/json"],
              textBody: !!body?.["text/plain"],
            })}
          </CodeBlock>
        )}
        {e.method === "GET" && <TryIt e={e} apiKey={apiKey} idPrefix={`try-${e.op.operationId}`} />}
      </div>
    </details>
  );
}
