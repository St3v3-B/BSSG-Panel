"use client";
/**
 * Commandopalet (Ctrl/Cmd+K, of de zoekknop in de kopbalk): springen naar pagina's en naar servers, websites,
 * databases, domeinen, mailboxen en (admins) gebruikers, plus acties op een server (start/stop/herstart, backup,
 * console) volgens de rechten die `search.global` per server teruggeeft. Zoeken gebeurt op de server.
 *
 * Toegankelijkheid: dialoog met een combobox (`aria-activedescendant`) en een listbox; pijltjes, Home/End, Enter,
 * → (acties van een server), ← of Backspace in een leeg veld (terug), Esc (sluiten). Resultaten worden aangekondigd.
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import type { Me, Permission, PowerAction, SearchHit, ServerStatus } from "@panel/api";
import { Archive, ArrowLeft, ChevronRight, CornerDownLeft, Database, FileText, Globe, GraduationCap, LineChart, Mail, Play, PlusCircle, RotateCw, Search, Server, Square, Terminal, User, type LucideIcon } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { powerAvailability } from "@/app/_components/power-buttons";
import { useNav } from "@/app/_components/nav-items";
import { useFeatures } from "@/app/_components/setup/use-features";
import { Button } from "@/app/_components/ui/button";
import { Spinner } from "@/app/_components/ui/spinner";
import { useDebounced } from "@/app/_hooks/use-debounced";
import { errorText } from "@/app/_lib/errors";
import { applyOptimisticPower } from "@/app/_lib/optimistic-power";
import { useT } from "@/app/_lib/i18n";
import { startTour } from "@/app/_components/onboarding/tour";
import { canCreateMinecraft } from "@/app/_components/onboarding/wizard-state";

interface Item {
  id: string;
  group: string;
  label: string;
  sub?: string | null;
  icon: LucideIcon;
  run: () => void;
  /** Heeft een actiepagina (servers en websites). */
  target?: ServerTarget;
  keywords?: string;
}

interface ServerTarget {
  uuid: string;
  name: string;
  status: ServerStatus | null;
  permissions: Permission[];
}

const KIND_ICON: Record<SearchHit["kind"], LucideIcon> = { server: Server, website: Globe, database: Database, domain: Globe, mailbox: Mail, user: User };

const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** Globale sneltoets; niet in de console (xterm) of de editor (Monaco), die Ctrl+K zelf gebruiken. */
export function useCommandPaletteShortcut(open: () => void): void {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key.toLowerCase() !== "k" || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.(".xterm, .monaco-editor")) return;
      e.preventDefault();
      open();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
}

/** Knop in de kopbalk (ook op mobiel) plus het palet zelf. */
export function CommandPalette({ me }: { me: Me }) {
  const t = useT().rt.palette;
  const [open, setOpen] = useState(false);
  const [mac, setMac] = useState(false);
  useEffect(() => setMac(isMac()), []);
  const show = useCallback(() => setOpen(true), []);
  useCommandPaletteShortcut(show);
  return (
    <>
      <Button variant="ghost" size="icon" className="lg:w-auto lg:gap-2 lg:px-2.5" onClick={show} aria-label={`${t.open} (${mac ? t.shortcutMac : t.shortcut})`} aria-keyshortcuts={mac ? "Meta+K" : "Control+K"} aria-haspopup="dialog" data-testid="palette-open" data-tour="command-palette">
        <Search className="size-4.5" />
        <kbd className="hidden rounded border border-border bg-muted/50 px-1.5 font-sans text-[11px] text-muted-foreground lg:inline">{mac ? t.shortcutMac : t.shortcut}</kbd>
      </Button>
      {open && <PaletteDialog me={me} onClose={() => setOpen(false)} />}
    </>
  );
}

function PaletteDialog({ me, onClose }: { me: Me; onClose: () => void }) {
  const t = useT();
  const p = t.rt.palette;
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const features = useFeatures();
  const utils = trpc.useUtils();
  const { panel, hubs, workspace } = useNav(!!me.isAdmin);
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const [target, setTarget] = useState<ServerTarget | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  const term = useDebounced(q.trim(), 180);
  const search = trpc.search.global.useQuery({ q: term, limit: 6 }, { enabled: term.length > 0 && !target, placeholderData: (prev) => prev, retry: false, staleTime: 10_000 });

  // De server van de huidige pagina (/servers/<uuid>/…), voor de groep "Deze server".
  const currentUuid = /^\/servers\/([0-9a-f-]{36})(?:\/|$)/.exec(pathname)?.[1] ?? null;
  const quota = trpc.account.quota.useQuery(undefined, { retry: false, staleTime: 60_000 });
  const current = trpc.servers.get.useQuery({ uuid: currentUuid ?? "" }, { enabled: !!currentUuid, retry: false, staleTime: 10_000 });

  const go = useCallback(
    (href: string) => {
      onClose();
      router.push(href);
    },
    [onClose, router],
  );

  const power = trpc.servers.power.useMutation();
  const backup = trpc.backups.create.useMutation();
  const runPower = useCallback(
    async (s: ServerTarget, action: PowerAction) => {
      onClose();
      const undo = await applyOptimisticPower(utils, s.uuid, action);
      // mutateAsync: het palet is dan al dicht (callbacks van mutate() lopen niet meer na unmount).
      power
        .mutateAsync({ uuid: s.uuid, action })
        .then(() => announce(p.done[action as "start" | "stop" | "restart"](s.name)))
        .catch((e: unknown) => (undo(), announce(p.failed(errorText(e)))))
        .finally(() => void utils.servers.list.invalidate());
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onClose, utils, power, p],
  );
  const announce = (msg: string) => window.dispatchEvent(new CustomEvent("panel:announce", { detail: msg }));

  const actionsFor = useCallback(
    (s: ServerTarget, group: string): Item[] => {
      const can = s.status ? powerAvailability(s.status) : { start: true, stop: true, restart: true, kill: true };
      const has = (x: Permission) => s.permissions.includes(x);
      const out: Item[] = [{ id: `${s.uuid}:open`, group, label: p.act.open, sub: s.name, icon: Server, run: () => go(`/servers/${s.uuid}`) }];
      if (has("console.read")) out.push({ id: `${s.uuid}:console`, group, label: p.act.console, sub: s.name, icon: Terminal, run: () => go(`/servers/${s.uuid}`), keywords: "console terminal log" });
      if (has("power") && can.start) out.push({ id: `${s.uuid}:start`, group, label: p.act.start, sub: s.name, icon: Play, run: () => void runPower(s, "start") });
      if (has("power") && can.restart) out.push({ id: `${s.uuid}:restart`, group, label: p.act.restart, sub: s.name, icon: RotateCw, run: () => void runPower(s, "restart") });
      if (has("power") && can.stop) out.push({ id: `${s.uuid}:stop`, group, label: p.act.stop, sub: s.name, icon: Square, run: () => void runPower(s, "stop") });
      if (has("backup.create") && features.backups)
        out.push({
          id: `${s.uuid}:backup`,
          group,
          label: p.act.backup,
          sub: s.name,
          icon: Archive,
          run: () => {
            backup
              .mutateAsync({ uuid: s.uuid })
              .then(() => (announce(p.done.backup(s.name)), void utils.backups.list.invalidate({ uuid: s.uuid })))
              .catch((e: unknown) => announce(p.failed(errorText(e))));
            go(`/servers/${s.uuid}/backups`);
          },
        });
      if (has("files.read")) out.push({ id: `${s.uuid}:files`, group, label: p.act.files, sub: s.name, icon: FileText, run: () => go(`/servers/${s.uuid}/files`) });
      if (has("console.read")) out.push({ id: `${s.uuid}:stats`, group, label: p.act.stats, sub: s.name, icon: LineChart, run: () => go(`/servers/${s.uuid}/stats`) });
      return out;
    },
    [p, go, runPower, backup, features.backups, utils],
  );

  // Pagina's per werkruimte: eerst die van de huidige werkruimte. Gebruikers zien alleen Panel.
  const pages = useMemo<Item[][]>(() => {
    const ws = t.shell.ws;
    const build = (groups: typeof panel, wsLabel: string | null): Item[] => {
      const out: Item[] = [];
      const seen = new Set<string>();
      const group = wsLabel ? t.shell.palette.pages(wsLabel) : p.groups.pages;
      for (const g of groups)
        for (const it of g.items) {
          if (seen.has(it.href)) continue;
          seen.add(it.href);
          out.push({ id: `page:${it.href}`, group, label: it.label, sub: `${g.title} · ${it.href}`, icon: it.icon, run: () => go(it.href), keywords: `${g.title} ${wsLabel ?? ""}` });
        }
      return out;
    };
    // Beheer: elke hub en elke tab (met hub en, bij de instellingen, de sectie als groep), zodat alles vindbaar is.
    const buildAdmin = (): Item[] => {
      const out: Item[] = [];
      const group = t.shell.palette.pages(ws.admin);
      for (const h of hubs) {
        const same = h.tabs.find((x) => x.href === h.href);
        out.push({ id: `page:${h.href}`, group, label: h.label, sub: `${ws.admin} · ${h.href}`, icon: h.icon, run: () => go(h.href), keywords: `${ws.admin} ${h.keywords ?? ""} ${same ? `${same.label} ${same.keywords ?? ""}` : ""}` });
        for (const x of h.tabs) {
          if (x.href === h.href) continue;
          const where = [h.label, x.section?.title].filter(Boolean).join(" · ");
          out.push({ id: `page:${x.href}`, group, label: x.label, sub: `${where} · ${x.href}`, icon: x.icon, run: () => go(x.href), keywords: `${ws.admin} ${where} ${x.keywords ?? ""}` });
        }
      }
      return out;
    };
    if (!hubs.length) return [build(panel, null)];
    const both = { panel: build(panel, ws.panel), admin: buildAdmin() };
    return workspace === "admin" ? [both.admin, both.panel] : [both.panel, both.admin];
  }, [panel, hubs, workspace, go, p.groups.pages, t.shell]);

  const items = useMemo<Item[]>(() => {
    if (target) {
      const s = q.trim().toLowerCase();
      return actionsFor(target, p.groups.actions).filter((x) => !s || `${x.label} ${x.keywords ?? ""}`.toLowerCase().includes(s));
    }
    const s = q.trim().toLowerCase();
    const out: Item[] = [];
    const cur = current.data;
    if (cur && currentUuid) {
      const acts = actionsFor({ uuid: cur.uuid, name: cur.name, status: cur.status, permissions: cur.permissions }, `${p.groups.current}: ${cur.name}`).filter((x) => !x.id.endsWith(":open"));
      out.push(...(s ? acts.filter((x) => `${x.label} ${x.keywords ?? ""}`.toLowerCase().includes(s)) : acts));
    }
    const match = (x: Item) => `${x.label} ${x.sub ?? ""} ${x.keywords ?? ""}`.toLowerCase().includes(s);
    // Vaste acties: "Nieuwe server" en de wizard "Nieuwe Minecraft-server" (wie servers mag maken) en de rondleiding opnieuw.
    const o = t.onb;
    const fixed: Item[] = [];
    if (canCreateMinecraft(me, quota.data)) fixed.push({ id: "act:new-server", group: p.groups.actions, label: t.swz.open, icon: PlusCircle, run: () => go("/servers/new"), keywords: t.swz.paletteKeywords });
    if (canCreateMinecraft(me, quota.data)) fixed.push({ id: "act:new-mc", group: p.groups.actions, label: o.wizard.open, icon: PlusCircle, run: () => go("/servers/new/minecraft"), keywords: "minecraft paper fabric folia velocity modpack server new nieuw aanmaken create wizard" });
    fixed.push({ id: "act:tour", group: p.groups.actions, label: o.tour.palette, icon: GraduationCap, run: () => (onClose(), startTour("user")), keywords: "tour rondleiding help uitleg onboarding" });
    if (me.isAdmin && me.totpVerified) fixed.push({ id: "act:tour-admin", group: p.groups.actions, label: o.tour.paletteAdmin, icon: GraduationCap, run: () => (onClose(), startTour("admin")), keywords: "tour rondleiding beheer admin help" });
    // Zonder zoekterm: de huidige werkruimte ruim, de andere kort; met zoekterm max. 6 per werkruimte.
    pages.forEach((list, i) => out.push(...(s ? list.filter(match) : list).slice(0, s ? 6 : i === 0 ? 10 : 4)));
    out.push(...(s ? fixed.filter(match) : fixed));
    if (s && search.data && term === q.trim()) {
      for (const h of search.data.hits) {
        const tgt: ServerTarget | undefined = (h.kind === "server" || h.kind === "website") && h.serverUuid ? { uuid: h.serverUuid, name: h.title, status: h.status, permissions: h.permissions } : undefined;
        // Resultaten die naar Beheer leiden (gebruikers, mail van anderen) staan in een eigen groep.
        const group = hubs.length && /^\/admin(\/|$)/.test(h.href) ? t.shell.palette.inWorkspace(p.groups[h.kind], t.shell.ws.admin) : p.groups[h.kind];
        out.push({ id: `${h.kind}:${h.id}`, group, label: h.title, sub: h.subtitle, icon: KIND_ICON[h.kind], run: () => go(h.href), target: tgt });
      }
    }
    // Groepen aaneengesloten houden (volgorde van eerste voorkomen), zodat elke kop maar één keer staat.
    const order = [...new Set(out.map((x) => x.group))];
    return order.flatMap((g) => out.filter((x) => x.group === g));
  }, [target, q, term, actionsFor, current.data, currentUuid, pages, search.data, go, p.groups, hubs.length, t.shell, t.onb, t.swz, me, quota.data, onClose]);

  useEffect(() => setHi(0), [q, target, search.data]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${hi}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [hi]);

  const enterActions = (it: Item | undefined) => {
    if (!it?.target) return false;
    setTarget(it.target);
    setQ("");
    input.current?.focus();
    return true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const n = items.length;
    if (e.key === "ArrowDown") (e.preventDefault(), setHi((i) => (n ? (i + 1) % n : 0)));
    else if (e.key === "ArrowUp") (e.preventDefault(), setHi((i) => (n ? (i - 1 + n) % n : 0)));
    else if (e.key === "Home" && n) (e.preventDefault(), setHi(0));
    else if (e.key === "End" && n) (e.preventDefault(), setHi(n - 1));
    else if (e.key === "Enter") {
      e.preventDefault();
      items[hi]?.run();
    } else if (e.key === "ArrowRight" && (e.currentTarget.selectionStart ?? 0) >= q.length) {
      if (enterActions(items[hi])) e.preventDefault();
    } else if ((e.key === "ArrowLeft" || e.key === "Backspace") && target && q === "") {
      e.preventDefault();
      setTarget(null);
    }
  };

  const activeId = items[hi] ? `${listId}-${hi}` : undefined;
  const loading = !target && term.length > 0 && search.isFetching;
  const status = target ? p.actionsFor(target.name) : !q.trim() ? p.minChars : loading ? p.searching : items.length ? `${items.length} ${p.results.toLowerCase()}` : p.empty;
  let lastGroup = "";

  return (
    <DialogPrimitive.Root open onOpenChange={(o) => !o && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[60] animate-fade bg-black/50 backdrop-blur-sm" />
        <DialogPrimitive.Content
          aria-describedby={`${listId}-help`}
          onOpenAutoFocus={(e) => (e.preventDefault(), input.current?.focus())}
          className="fixed inset-x-2 top-[max(0.5rem,env(safe-area-inset-top))] z-[60] flex max-h-[min(36rem,calc(100dvh-1rem))] animate-rise flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-pop outline-none sm:inset-x-auto sm:left-1/2 sm:top-[12vh] sm:w-[min(40rem,calc(100vw-2rem))] sm:-translate-x-1/2"
          data-testid="command-palette"
        >
          <DialogPrimitive.Title className="sr-only">{p.label}</DialogPrimitive.Title>
          <div className="flex items-center gap-2 border-b border-border px-3 sm:px-4">
            {target ? (
              <button type="button" className="grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground" onClick={() => (setTarget(null), input.current?.focus())} aria-label={p.back} data-testid="palette-back">
                <ArrowLeft className="size-4.5" />
              </button>
            ) : (
              <Search aria-hidden className="size-5 shrink-0 text-muted-foreground" />
            )}
            <input
              ref={input}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={onKeyDown}
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-activedescendant={activeId}
              aria-autocomplete="list"
              aria-label={target ? p.placeholderActions(target.name) : p.placeholder}
              placeholder={target ? p.placeholderActions(target.name) : p.placeholder}
              className="h-14 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-sm"
              autoComplete="off"
              spellCheck={false}
              data-testid="palette-input"
            />
            {loading && <Spinner className="shrink-0" />}
          </div>
          <ul ref={list} id={listId} role="listbox" aria-label={p.results} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2" data-testid="palette-list">
            {items.map((it, i) => {
              const header = it.group !== lastGroup ? it.group : null;
              lastGroup = it.group;
              const Icon = it.icon;
              return (
                <li key={it.id} role="presentation">
                  {header && (
                    <div role="presentation" className="px-3 pb-1 pt-3 text-xs font-medium uppercase tracking-wider text-muted-foreground first:pt-1">
                      {header}
                    </div>
                  )}
                  <div
                    id={`${listId}-${i}`}
                    role="option"
                    aria-selected={i === hi}
                    data-index={i}
                    data-testid="palette-item"
                    onMouseMove={() => i !== hi && setHi(i)}
                    onClick={() => it.run()}
                    className={cn("flex min-h-11 cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-sm", i === hi ? "bg-accent text-accent-foreground" : "text-foreground/90")}
                  >
                    <Icon aria-hidden className="size-4.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{it.label}</span>
                      {it.sub && <span className="block truncate text-xs text-muted-foreground">{it.sub}</span>}
                    </span>
                    {it.target ? (
                      <button
                        type="button"
                        tabIndex={-1}
                        className="grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-background/60 hover:text-foreground"
                        aria-label={p.actionsFor(it.label)}
                        onClick={(e) => (e.stopPropagation(), enterActions(it))}
                        data-testid="palette-actions"
                      >
                        <ChevronRight className="size-4" />
                      </button>
                    ) : (
                      i === hi && <CornerDownLeft aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-2 text-xs text-muted-foreground">
            <span role="status" aria-live="polite" data-testid="palette-status">
              {status}
            </span>
            <span id={`${listId}-help`} className="hidden sm:inline">
              {p.help}
            </span>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** Korte bevestiging van een palet-actie (rechtsonder), ook voor schermlezers. */
export function PaletteAnnouncer() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const on = (e: Event) => {
      setMsg((e as CustomEvent<string>).detail);
      clearTimeout(timer);
      timer = setTimeout(() => setMsg(null), 5000);
    };
    window.addEventListener("panel:announce", on);
    return () => (window.removeEventListener("panel:announce", on), clearTimeout(timer));
  }, []);
  return (
    <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-[70] flex justify-center px-4 sm:justify-end" data-testid="announcer">
      {msg && <div className="pointer-events-auto max-w-sm rounded-xl border border-border bg-popover px-4 py-3 text-sm text-popover-foreground shadow-pop">{msg}</div>}
    </div>
  );
}
