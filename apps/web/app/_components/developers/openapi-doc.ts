/** Het OpenAPI-document van /api/v1 lezen, groeperen en filteren op wat deze gebruiker met een sleutel mag. Puur. */
import type { FeatureFlags, FeatureKey } from "@panel/api";

export type Json = Record<string, unknown>;
export interface Param {
  name: string;
  in: "path" | "query";
  required?: boolean;
  description?: string;
  schema?: Json;
}
export interface Operation {
  operationId: string;
  tags: string[];
  summary: string;
  "x-permission"?: string | null;
  /** Alleen voor admins (de huidige API heeft er geen: sleutels komen nooit bij beheerfuncties). */
  "x-admin"?: boolean;
  parameters?: Param[];
  requestBody?: { content: Record<string, { schema: Json }> };
  responses: Record<string, { content?: Record<string, { schema: Json }> }>;
}
export interface OpenApiDoc {
  openapi: string;
  servers: Array<{ url: string }>;
  paths: Record<string, Record<string, Operation>>;
}
export interface Endpoint {
  method: string;
  path: string;
  op: Operation;
}
export interface EndpointGroup {
  tag: string;
  endpoints: Endpoint[];
}

/** Endpoints in documentvolgorde, gegroepeerd per tag. */
export function groupEndpoints(doc: OpenApiDoc): EndpointGroup[] {
  const groups = new Map<string, Endpoint[]>();
  for (const [path, methods] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      const tag = op.tags[0] ?? "other";
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag)!.push({ method: method.toUpperCase(), path, op });
    }
  }
  return [...groups].map(([tag, endpoints]) => ({ tag, endpoints }));
}

/** Een JSON-schema kort weergeven (types, geen patterns). */
export function schemaSketch(s: Json | undefined, depth = 0): unknown {
  if (!s || depth > 4) return "…";
  if (Array.isArray(s.anyOf)) return (s.anyOf as Json[]).map((x) => schemaSketch(x, depth)).filter((x) => x !== "null").join(" | ") + ((s.anyOf as Json[]).some((x) => x.type === "null") ? " | null" : "");
  if (s.enum) return (s.enum as unknown[]).map((x) => String(x)).join(" | ");
  if (Array.isArray(s.type)) return (s.type as string[]).join(" | ");
  if (s.type === "object" || s.properties) {
    const props = (s.properties ?? {}) as Record<string, Json>;
    const req = new Set((s.required as string[]) ?? []);
    return Object.fromEntries(Object.entries(props).map(([k, v]) => [req.has(k) ? k : `${k}?`, schemaSketch(v, depth + 1)]));
  }
  if (s.type === "array") return [schemaSketch(s.items as Json, depth + 1)];
  if (s.type === "string" && s.format) return `string (${s.format})`;
  return s.type ?? "any";
}

/** Welke tag bij welke functie (setup → functies) hoort; staat die uit, dan werkt het endpoint niet. */
export const TAG_FEATURE: Partial<Record<string, FeatureKey>> = { backups: "backups", databases: "databases" };

/** Wat deze gebruiker met een sleutel kan bereiken. */
export interface ApiAccess {
  /** Rechten die de gebruiker op minstens één server heeft. */
  permissions: ReadonlySet<string>;
  isAdmin: boolean;
  features: FeatureFlags;
}

export type Visibility = "visible" | "permission" | "feature" | "admin";

export function endpointVisibility(e: Endpoint, a: ApiAccess): Visibility {
  if (e.op["x-admin"] && !a.isAdmin) return "admin";
  const f = TAG_FEATURE[e.op.tags[0] ?? ""];
  if (f && !a.features[f]) return "feature";
  const p = e.op["x-permission"];
  if (p && !a.permissions.has(p)) return "permission";
  return "visible";
}

/** Alleen de endpoints die deze gebruiker kan gebruiken, plus hoeveel er om welke reden verborgen zijn. */
export function visibleGroups(groups: EndpointGroup[], a: ApiAccess): { groups: EndpointGroup[]; hidden: { permission: number; feature: number } } {
  const hidden = { permission: 0, feature: 0 };
  const out: EndpointGroup[] = [];
  for (const g of groups) {
    const endpoints = g.endpoints.filter((e) => {
      const v = endpointVisibility(e, a);
      if (v === "permission") hidden.permission++;
      else if (v === "feature") hidden.feature++;
      return v === "visible";
    });
    if (endpoints.length) out.push({ tag: g.tag, endpoints });
  }
  return { groups: out, hidden };
}

/** Zoeken op pad, methode, operationId, (vertaalde) omschrijving en recht. */
export function searchGroups(groups: EndpointGroup[], query: string, summaryOf: (e: Endpoint) => string): EndpointGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return groups;
  return groups
    .map((g) => ({
      tag: g.tag,
      endpoints: g.endpoints.filter((e) => {
        const hay = [e.method, e.path, e.op.operationId, e.op.summary, summaryOf(e), e.op["x-permission"] ?? "", g.tag].join(" ").toLowerCase();
        return words.every((w) => hay.includes(w));
      }),
    }))
    .filter((g) => g.endpoints.length);
}
