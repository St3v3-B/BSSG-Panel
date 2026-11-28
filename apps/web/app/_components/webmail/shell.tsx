"use client";
import {
  Archive,
  CircleHelp,
  Forward,
  Mail,
  Reply,
  Star,
  Trash2,
  Command as CommandIcon,
  FilePen,
  Keyboard,
  LogOut,
  Moon,
  Palmtree,
  PenSquare,
  RefreshCw,
  Rows3,
  Settings,
  Sun,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/app/_components/ui/dropdown-menu";
import { Dialog, SheetContent, DialogTitle } from "@/app/_components/ui/dialog";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { SenderAvatar } from "./avatar";
import { ComposerDock } from "./composer";
import { ComposerProvider, useComposer } from "./composer-context";
import { useHotkeys } from "./lib/use-hotkeys";
import { useLive, type LiveEvent } from "./live";
import { MessageList } from "./message-list";
import { mockIncoming } from "./mock-live";
import { CommandPalette, type Command } from "./palette";
import { Reader } from "./reader";
import { SEARCH_INPUT_ID, SearchBox } from "./search";
import { SettingsDialog, type SettingsTab } from "./settings";
import { ShortcutsHelp } from "./shortcuts-help";
import { folderIcon, Sidebar } from "./sidebar";
import { MailProvider, PAGE_SIZE, useFolderLabel, useMail } from "./store";
import { applyWebmailTheme, setWebmailTheme, useWebmailTheme } from "./theme";
import { ToastProvider } from "./toasts";
import { wm } from "./trpc";
import type { WebmailMe } from "./types";

const LIST_W_KEY = "webmail_list_w";

export function WebmailShell({ me }: { me: WebmailMe }) {
  return (
    <ToastProvider>
      <MailProvider me={me}>
        <ComposerBridge />
      </MailProvider>
    </ToastProvider>
  );
}

function ComposerBridge() {
  const { folder } = useMail();
  return (
    <ComposerProvider folder={folder}>
      <ShellInner />
      <ComposerDock />
    </ComposerProvider>
  );
}

function ShellInner() {
  const t = useT();
  const w = t.webmail;
  const m = useMail();
  const composer = useComposer();
  const utils = wm.useUtils();
  const qc = useQueryClient();
  const theme = useWebmailTheme();
  const label = useFolderLabel();
  const [navOpen, setNavOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [listW, setListW] = useState(400);
  const logout = wm.auth.logout.useMutation({
    onSettled: () => {
      qc.clear();
      utils.auth.me.setData(undefined, null);
    },
  });
  const ownAddresses = composer.ownAddresses.size ? composer.ownAddresses : new Set([m.me.address]);

  // Thema en dichtheid uit de instellingen (gelden op elk apparaat).
  const serverTheme = m.settings?.theme;
  useEffect(() => {
    if (serverTheme && serverTheme !== theme.choice) setWebmailTheme(serverTheme);
    // alleen bij laden
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverTheme]);
  useEffect(() => applyWebmailTheme(theme.choice), [theme.choice]);

  useEffect(() => {
    try {
      const v = Number(localStorage.getItem(LIST_W_KEY));
      if (v >= 300 && v <= 720) setListW(v);
    } catch {
      /* geen storage */
    }
  }, []);

  // Tabtitel "(3) Inbox · adres".
  const inbox = m.folderByRole("inbox");
  const curName = label(m.folderInfo, m.folder);
  useEffect(() => {
    const unseen = m.folderInfo?.role === "inbox" || !m.folderInfo ? (inbox?.unseen ?? 0) : m.folderInfo.unseen;
    document.title = `${w.docTitle(curName, unseen)} · ${m.me.address}`;
  }, [curName, inbox?.unseen, m.folderInfo, m.me.address, w]);

  // Mobiel: de terugknop van de browser/telefoon gaat van het bericht terug naar de lijst.
  const openFn = m.open;
  useEffect(() => {
    if (m.mobileView !== "reader" || window.matchMedia?.("(min-width: 768px)").matches) return;
    history.pushState({ wmReader: true }, "");
    const on = () => openFn(null);
    window.addEventListener("popstate", on);
    return () => {
      window.removeEventListener("popstate", on);
      if ((history.state as { wmReader?: boolean } | null)?.wmReader) history.back();
    };
  }, [m.mobileView, openFn]);

  // ---------- live ----------
  const liveToken = wm.liveToken.useMutation();
  const onLive = useCallback(
    (e: LiveEvent) => {
      if (e.event === "new_mail" || e.event === "expunge") {
        void utils.folders.list.invalidate();
        if (e.folder === m.folder) {
          void utils.messages.list.invalidate({ folder: m.folder }).then(() => e.event === "new_mail" && m.markArrived([e.uid]));
        }
      } else if (e.event === "folder_counts") {
        utils.folders.list.setData(undefined, (fs) => fs?.map((f) => (f.name === e.folder ? { ...f, unseen: e.unseen, total: e.total } : f)));
      } else if (e.event === "flags") {
        const seen = e.flags.includes("\\Seen");
        const flagged = e.flags.includes("\\Flagged");
        utils.messages.list.setInfiniteData({ folder: e.folder, search: null, limit: PAGE_SIZE }, (d) =>
          d ? { ...d, pages: d.pages.map((p) => ({ ...p, items: p.items.map((x) => (x.uid === e.uid ? { ...x, flags: e.flags, seen, flagged } : x)) })) } : d,
        );
      }
    },
    [m, utils],
  );
  const live = useLive({
    enabled: true,
    getToken: () => liveToken.mutateAsync(),
    onEvent: (e) => {
      // Mock: het bericht staat al in de cache, alleen de animatie.
      if (e.event === "new_mail" && e.uid >= 900_000) {
        m.markArrived([e.uid]);
        return;
      }
      onLive(e);
    },
    simulate: async () => mockIncoming(utils, m.me, m.folder),
    mockEveryMs: Number(process.env.NEXT_PUBLIC_WEBMAIL_MOCK_EVERY_MS) || 40_000,
  });

  // ---------- navigatie tussen gesprekken ----------
  const idx = m.rows.findIndex((r) => r.key === (m.openKey ?? m.focusKey));
  const openRow = m.rows.find((r) => r.key === m.openKey) ?? null;
  const go = (d: 1 | -1) => {
    const base = idx < 0 ? (d === 1 ? -1 : m.rows.length) : idx;
    const next = m.rows[base + d];
    if (!next) {
      if (d === 1 && m.listQuery.hasNextPage) void m.listQuery.fetchNextPage();
      return;
    }
    if (m.openKey) m.open(next.key);
    else m.setFocusKey(next.key);
  };
  const target = () => {
    const sel = m.rows.filter((r) => m.selected.has(r.key));
    if (sel.length) return sel;
    const r = openRow ?? m.rows.find((x) => x.key === m.focusKey);
    return r ? [r] : [];
  };
  const one = () => openRow ?? m.rows.find((x) => x.key === m.focusKey) ?? null;
  const gAt = useRef(0);
  const overlays = palette || help || settingsTab != null || navOpen;

  useHotkeys(
    {
      j: () => go(1),
      k: () => go(-1),
      ArrowDown: () => go(1),
      ArrowUp: () => go(-1),
      Enter: () => {
        const r = m.rows.find((x) => x.key === m.focusKey) ?? m.rows[0];
        if (r) m.open(r.key);
      },
      o: () => {
        const r = m.rows.find((x) => x.key === m.focusKey);
        if (r) m.open(r.key);
      },
      Escape: () => {
        if (m.selected.size) m.setSelected(new Set());
        else if (m.openKey) m.open(null);
      },
      x: () => m.focusKey && m.toggleSelect(m.focusKey),
      e: () => m.role !== "archive" && m.act.archive(target()),
      "#": () => m.act.trash(target()),
      Delete: () => m.act.trash(target()),
      s: () => {
        if (Date.now() - gAt.current < 1200) {
          gAt.current = 0;
          const f = m.folderByRole("sent");
          if (f) m.setFolder(f.name);
          return;
        }
        const rs = target();
        if (rs.length) m.act.setFlagged(rs, rs.some((r) => !r.flagged));
      },
      u: () => {
        const rs = target();
        if (rs.length) m.act.setSeen(rs, false);
      },
      r: () => {
        const r = one();
        if (r) void composer.openReply("reply", r.latest);
      },
      a: () => {
        const r = one();
        if (r) void composer.openReply("replyAll", r.latest);
      },
      f: () => {
        const r = one();
        if (r) void composer.openReply("forward", r.latest);
      },
      c: () => composer.openNew(),
      "/": () => document.getElementById(SEARCH_INPUT_ID)?.focus(),
      "?": () => setHelp(true),
      "mod+k": () => setPalette((p) => !p),
      g: () => (gAt.current = Date.now()),
      i: () => {
        if (Date.now() - gAt.current < 1200) m.setFolder(inbox?.name ?? "INBOX");
        gAt.current = 0;
      },
      d: () => {
        if (Date.now() - gAt.current < 1200) {
          const f = m.folderByRole("drafts");
          if (f) m.setFolder(f.name);
        }
        gAt.current = 0;
      },
    },
    !overlays,
  );
  // Ctrl+K ook als er een dialoog open is (om te sluiten).
  useHotkeys({ "mod+k": () => setPalette((p) => !p) }, overlays && palette);

  const commands: Command[] = useMemo(() => {
    const p = w.palette;
    const list: Command[] = [
      { id: "compose", label: p.compose, group: p.groupActions, icon: PenSquare, hint: "C", run: () => composer.openNew() },
      { id: "refresh", label: p.refresh, group: p.groupActions, icon: RefreshCw, run: () => void m.listQuery.refetch() },
      { id: "theme", label: p.theme, group: p.groupActions, icon: theme.dark ? Sun : Moon, run: () => theme.set(theme.dark ? "light" : "dark") },
      { id: "settings", label: p.settings, group: p.groupActions, icon: Settings, run: () => setSettingsTab("general") },
      { id: "shortcuts", label: p.shortcuts, group: p.groupActions, icon: Keyboard, hint: "?", run: () => setHelp(true) },
      { id: "logout", label: p.logout, group: p.groupActions, icon: LogOut, run: () => logout.mutate() },
    ];
    const cur = target();
    if (cur.length) {
      const one_ = cur[0]!;
      list.unshift(
        { id: "reply", label: w.actions.reply, group: p.groupActions, icon: Reply, hint: "R", run: () => void composer.openReply("reply", one_.latest) },
        { id: "forward", label: w.actions.forward, group: p.groupActions, icon: Forward, hint: "F", run: () => void composer.openReply("forward", one_.latest) },
        ...(m.role !== "archive" ? [{ id: "archive", label: w.actions.archive, group: p.groupActions, icon: Archive, hint: "E", run: () => m.act.archive(cur) }] : []),
        { id: "delete", label: w.actions.delete, group: p.groupActions, icon: Trash2, hint: "#", run: () => m.act.trash(cur) },
        { id: "star", label: cur.some((r) => !r.flagged) ? w.actions.star : w.actions.unstar, group: p.groupActions, icon: Star, hint: "S", run: () => m.act.setFlagged(cur, cur.some((r) => !r.flagged)) },
        { id: "unread", label: w.actions.markUnread, group: p.groupActions, icon: Mail, hint: "U", run: () => m.act.setSeen(cur, false) },
      );
    }
    for (const f of m.folders) {
      list.push({ id: `folder:${f.name}`, label: label(f), group: p.groupFolders, icon: folderIcon(f), keywords: f.name, run: () => m.setFolder(f.name) });
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w, composer, m, theme, label, logout, palette]);

  // ---------- kolombreedte ----------
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = listW;
    let cur = w0;
    const move = (ev: PointerEvent) => {
      cur = Math.max(300, Math.min(720, w0 + ev.clientX - x0));
      setListW(cur);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.cursor = "";
      try {
        localStorage.setItem(LIST_W_KEY, String(Math.round(cur)));
      } catch {
        /* geen storage */
      }
    };
    document.body.style.cursor = "col-resize";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const reader = m.mobileView === "reader";

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground" data-density={m.settings?.density ?? "comfortable"} data-testid="webmail-shell">
      {/* kop (desktop) */}
      <header className="hidden h-16 shrink-0 items-center gap-4 px-4 md:flex xl:px-5">
        <div className="flex w-[52px] shrink-0 items-center gap-2.5 xl:w-[236px]">
          <div className="brand-gradient grid size-9 shrink-0 place-items-center rounded-xl text-white shadow-md shadow-primary/25">
            <Mail className="size-[18px]" strokeWidth={2} />
          </div>
          <div className="hidden min-w-0 leading-tight xl:block">
            <p className="text-[15px] font-semibold tracking-tight">{w.appName}</p>
            <p className="truncate text-xs text-muted-foreground">{m.me.domain}</p>
          </div>
        </div>
        <SearchBox className="w-full max-w-2xl flex-1" />
        <div className="ml-auto flex items-center gap-1">
          <span
            className={cn("mr-1 hidden items-center gap-1.5 rounded-full px-2.5 py-1 text-xs lg:flex", live === "live" ? "text-success" : "text-muted-foreground")}
            title={live === "live" ? w.nav.live : w.nav.offline}
            data-testid="webmail-live"
            data-state={live}
          >
            <span className={cn("size-1.5 rounded-full", live === "live" ? "animate-pulse bg-success" : "bg-muted-foreground/60")} />
            {live === "live" ? "Live" : w.nav.offline}
          </span>
          <HeadIcon label={`${w.palette.label} (Ctrl+K)`} onClick={() => setPalette(true)} testId="webmail-palette-open">
            <CommandIcon />
          </HeadIcon>
          <HeadIcon label={`${w.nav.shortcuts} (?)`} onClick={() => setHelp(true)}>
            <CircleHelp />
          </HeadIcon>
          <HeadIcon label={w.nav.settings} onClick={() => setSettingsTab("general")} testId="webmail-settings-open">
            <Settings />
          </HeadIcon>
          <AccountMenu onSettings={setSettingsTab} onHelp={() => setHelp(true)} onLogout={() => logout.mutate()} />
        </div>
      </header>

      <div className="flex min-h-0 flex-1 md:gap-0 md:pb-3 md:pr-3">
        {/* mappen */}
        <aside className="hidden w-[84px] shrink-0 md:block xl:hidden">
          <Sidebar rail onCompose={() => composer.openNew()} />
        </aside>
        <aside className="hidden w-[260px] shrink-0 xl:block">
          <Sidebar onCompose={() => composer.openNew()} />
        </aside>

        {/* lijst + lezen */}
        <main className="relative flex min-w-0 flex-1 overflow-hidden md:rounded-2xl md:border md:border-border md:bg-card md:shadow-card">
          <div
            className={cn(
              "absolute inset-0 flex flex-col bg-background transition-transform duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)] md:static md:w-[var(--wm-list-w)] md:shrink-0 md:translate-x-0 md:border-r md:border-border md:bg-transparent",
              reader ? "-translate-x-[30%]" : "translate-x-0",
            )}
            style={{ ["--wm-list-w" as string]: `${listW}px` }}
            aria-hidden={reader ? true : undefined}
          >
            <MessageList onOpenNav={() => setNavOpen(true)} ownAddresses={ownAddresses} />
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="resize"
            onPointerDown={startResize}
            onDoubleClick={() => setListW(400)}
            className="group absolute bottom-0 top-0 z-10 hidden w-3 -translate-x-1.5 cursor-col-resize md:block"
            style={{ left: listW }}
          >
            <span className="mx-auto block h-full w-px bg-transparent transition-colors group-hover:bg-primary/50" />
          </div>
          <div
            className={cn(
              "absolute inset-0 flex min-w-0 flex-col bg-background transition-[transform,box-shadow,visibility] duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)] md:static md:flex-1 md:translate-x-0 md:bg-transparent md:shadow-none",
              reader ? "translate-x-0 shadow-[-12px_0_32px_-16px_rgb(0_0_0/0.4)] md:shadow-none" : "invisible translate-x-full md:visible",
            )}
          >
            <Reader
              row={openRow}
              ownAddresses={ownAddresses}
              onPrev={idx > 0 ? () => go(-1) : undefined}
              onNext={idx >= 0 && (idx < m.rows.length - 1 || m.listQuery.hasNextPage) ? () => go(1) : undefined}
            />
          </div>
        </main>
      </div>

      {/* mobiel: zwevende opstelknop */}
      {!reader && (
        <button
          type="button"
          onClick={() => composer.openNew()}
          aria-label={w.nav.compose}
          className="fixed bottom-[max(1.25rem,env(safe-area-inset-bottom))] right-5 z-30 flex h-14 items-center gap-2 rounded-2xl bg-primary px-5 font-semibold text-primary-foreground shadow-lg shadow-primary/30 transition-transform active:scale-95 md:hidden"
          data-testid="webmail-compose-fab"
        >
          <PenSquare className="size-5" />
          {w.nav.compose}
        </button>
      )}

      {/* mobiel: mappenlade */}
      <Dialog open={navOpen} onOpenChange={setNavOpen}>
        <SheetContent aria-describedby={undefined}>
          <DialogTitle className="sr-only">{w.nav.folders}</DialogTitle>
          <div className="flex items-center gap-3 px-5 pb-4 pt-5">
            <SenderAvatar name={m.me.name} address={m.me.address} size={40} />
            <div className="min-w-0">
              <p className="truncate font-semibold">{m.me.name || m.me.address}</p>
              <p className="truncate text-xs text-muted-foreground">{m.me.address}</p>
            </div>
          </div>
          <div className="min-h-0 flex-1">
            <Sidebar
              onCompose={() => {
                setNavOpen(false);
                composer.openNew();
              }}
              onNavigate={() => setNavOpen(false)}
            />
          </div>
          <div className="flex gap-1 border-t border-border p-3">
            <button type="button" onClick={() => (setNavOpen(false), setSettingsTab("general"))} className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl text-sm hover:bg-accent">
              <Settings className="size-4" />
              {w.nav.settings}
            </button>
            <button type="button" onClick={() => theme.set(theme.dark ? "light" : "dark")} aria-label={theme.dark ? t.theme.toLight : t.theme.toDark} className="grid size-11 place-items-center rounded-xl hover:bg-accent">
              {theme.dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </button>
            <button type="button" onClick={() => logout.mutate()} aria-label={w.nav.logout} className="grid size-11 place-items-center rounded-xl text-muted-foreground hover:bg-accent hover:text-destructive">
              <LogOut className="size-4" />
            </button>
          </div>
        </SheetContent>
      </Dialog>

      <CommandPalette open={palette} onOpenChange={setPalette} commands={commands} onSearch={(q) => m.setSearch(q)} />
      <ShortcutsHelp open={help} onOpenChange={setHelp} />
      <SettingsDialog open={settingsTab != null} onOpenChange={(o) => !o && setSettingsTab(null)} me={m.me} initialTab={settingsTab ?? "general"} />
    </div>
  );
}

function HeadIcon({ label, onClick, children, testId }: { label: string; onClick: () => void; children: React.ReactNode; testId?: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} data-testid={testId} className="grid size-10 place-items-center rounded-xl text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [&_svg]:size-[18px]">
      {children}
    </button>
  );
}

function AccountMenu({ onSettings, onHelp, onLogout }: { onSettings: (t: SettingsTab) => void; onHelp: () => void; onLogout: () => void }) {
  const t = useT();
  const w = t.webmail;
  const { me, settings } = useMail();
  const theme = useWebmailTheme();
  const utils = wm.useUtils();
  const upd = wm.settings.update.useMutation({ onSuccess: (s) => utils.settings.get.setData(undefined, s) });
  const vac = wm.vacation.get.useQuery(undefined, { staleTime: 5 * 60_000 });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={w.nav.account} className="relative ml-1 rounded-full outline-none ring-offset-2 ring-offset-background focus-visible:ring-2 focus-visible:ring-ring" data-testid="webmail-account">
          <SenderAvatar name={me.name} address={me.address} size={36} />
          {vac.data?.enabled && <span aria-hidden className="absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2 border-background bg-warning" />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <div className="flex items-center gap-3 px-2.5 py-2.5">
          <SenderAvatar name={me.name} address={me.address} size={40} />
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">{me.name || me.address.split("@")[0]}</p>
            <p className="truncate text-xs text-muted-foreground">{me.address}</p>
          </div>
        </div>
        {vac.data?.enabled && (
          <button type="button" onClick={() => onSettings("vacation")} className="mx-1 mb-1 flex w-[calc(100%-0.5rem)] items-center gap-2 rounded-lg bg-warning/12 px-2.5 py-2 text-left text-xs font-medium text-foreground">
            <span className="size-2 rounded-full bg-warning" />
            {w.settings.vacationActive}
          </button>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onSettings("general")}>
          <Settings />
          {w.nav.settings}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onSettings("vacation")}>
          <Palmtree />
          {w.settings.tabs.vacation}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onSettings("signatures")}>
          <FilePen />
          {w.settings.tabs.signatures}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => theme.set(theme.dark ? "light" : "dark")}>
          {theme.dark ? <Sun /> : <Moon />}
          {theme.dark ? t.theme.toLight : t.theme.toDark}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => upd.mutate({ density: settings?.density === "compact" ? "comfortable" : "compact" })}>
          <Rows3 />
          {w.palette.density}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onHelp}>
          <Keyboard />
          {w.nav.shortcuts}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onLogout} data-testid="webmail-logout">
          <LogOut />
          {w.nav.logout}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

