"use client";
/** De API-pagina (/developers): sleutels, snel starten, documentatie en SFTP/SSH, als tabbladen (#keys enz.). */
import { BookOpen, KeyRound, Rocket, Server } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ApiKeysCard } from "@/app/_components/account/api-keys-card";
import { PageHeader } from "@/app/_components/page-header";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { DevAccess } from "./access";
import { ApiDocs } from "./api-docs";
import { Quickstart } from "./quickstart";
import { useApiAccess, useApiServers, useOpenApiDoc } from "./use-api-context";

export const API_TABS = ["keys", "quickstart", "docs", "access"] as const;
export type ApiTab = (typeof API_TABS)[number];
const ICONS = { keys: KeyRound, quickstart: Rocket, docs: BookOpen, access: Server } as const;

/** Tabblad uit de hash; oude links (`#api-keys`) komen bij de sleutels uit. */
export function tabFromHash(hash: string): ApiTab | null {
  const h = hash.replace(/^#/, "");
  if (h === "api-keys") return "keys";
  return (API_TABS as readonly string[]).includes(h) ? (h as ApiTab) : null;
}

export function ApiHub({ origin: originProp, initialTab }: { origin?: string; initialTab?: ApiTab }) {
  const t = useT();
  const h = t.devaccess.hub;
  const [origin, setOrigin] = useState(originProp ?? "");
  const [tab, setTabState] = useState<ApiTab>(initialTab ?? "keys");
  // De geplakte sleutel voor "probeer het": alleen in deze state, nooit opgeslagen.
  const [apiKey, setApiKey] = useState("");
  const { doc, error } = useOpenApiDoc();
  const { servers } = useApiServers();
  const access = useApiAccess(servers);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    if (!originProp) setOrigin(window.location.origin);
    const sync = () => {
      const fromHash = tabFromHash(window.location.hash);
      if (fromHash) setTabState(fromHash);
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, [originProp]);

  const setTab = useCallback((next: ApiTab, focus = false) => {
    setTabState(next);
    try {
      window.history.replaceState(window.history.state, "", `#${next}`);
    } catch {
      /* geen history (tests) */
    }
    if (focus) tabRefs.current[next]?.focus();
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = API_TABS.indexOf(tab);
    const next = e.key === "ArrowRight" ? API_TABS[(i + 1) % API_TABS.length] : e.key === "ArrowLeft" ? API_TABS[(i - 1 + API_TABS.length) % API_TABS.length] : e.key === "Home" ? API_TABS[0] : e.key === "End" ? API_TABS[API_TABS.length - 1] : null;
    if (next) {
      e.preventDefault();
      setTab(next, true);
    }
  };

  return (
    <div className="mx-auto max-w-5xl min-w-0">
      <PageHeader title={h.title} description={h.description} />
      <div role="tablist" aria-label={h.tabsLabel} className="scrollbar-none -mx-4 mb-6 flex snap-x gap-1 overflow-x-auto border-b border-border px-4 sm:mx-0 sm:px-0">
        {API_TABS.map((k) => {
          const Icon = ICONS[k];
          const active = tab === k;
          return (
            <button
              key={k}
              ref={(el) => {
                tabRefs.current[k] = el;
              }}
              type="button"
              role="tab"
              id={`api-tab-${k}`}
              aria-selected={active}
              aria-controls={`api-panel-${k}`}
              tabIndex={active ? 0 : -1}
              onClick={() => setTab(k)}
              onKeyDown={onKeyDown}
              data-testid={`api-tab-${k}`}
              className={cn(
                "-mb-px inline-flex min-h-11 snap-start items-center gap-2 whitespace-nowrap border-b-2 px-3.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 [&_svg]:size-4",
                active ? "border-primary text-foreground [&_svg]:text-primary" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon aria-hidden /> {h.tabs[k]}
            </button>
          );
        })}
      </div>
      <div role="tabpanel" id={`api-panel-${tab}`} aria-labelledby={`api-tab-${tab}`} className="min-w-0" data-testid={`api-panel-${tab}`}>
        {tab === "keys" && <ApiKeysCard />}
        {tab === "quickstart" && <Quickstart origin={origin} servers={servers} doc={doc} access={access} apiKey={apiKey} onApiKey={setApiKey} onKeys={() => setTab("keys")} />}
        {tab === "docs" && <ApiDocs doc={doc} error={error} access={access} origin={origin} apiKey={apiKey} onApiKey={setApiKey} />}
        {tab === "access" && <DevAccess servers={servers} />}
      </div>
    </div>
  );
}
