"use client";
/**
 * Toestand van de webmail-app: huidige map, zoekopdracht, open gesprek, selectie, en de acties (met optimistische
 * updates van de react-query-cache). Eén context voor de shell; componenten lezen hem met useMail().
 */
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { useT } from "@/app/_lib/i18n";
import { errorInfo } from "@/app/_lib/errors";
import { wm } from "./trpc";
import { useToast } from "./toasts";
import type { WebmailFolder, WebmailFolderRole, WebmailMe, WebmailMessagePage, WebmailMessageSummary, WebmailSettings } from "./types";

export const PAGE_SIZE = 50;

export interface Row {
  /** threadId (gesprekweergave) of `uid:<n>`. */
  key: string;
  threadId: string;
  /** Berichten in dit gesprek op de geladen pagina's, nieuwste eerst. */
  messages: WebmailMessageSummary[];
  latest: WebmailMessageSummary;
  unseen: number;
  flagged: boolean;
  hasAttachments: boolean;
  /** Unieke afzenders, oudste eerst. */
  participants: Array<{ name: string | null; address: string }>;
}

export type MobileView = "list" | "reader";

interface MailCtx {
  me: WebmailMe;
  settings: WebmailSettings | undefined;
  folders: WebmailFolder[];
  folder: string;
  folderInfo: WebmailFolder | undefined;
  role: WebmailFolderRole | null;
  setFolder: (name: string) => void;
  folderByRole: (r: WebmailFolderRole) => WebmailFolder | undefined;
  search: string | null;
  setSearch: (q: string | null) => void;
  rows: Row[];
  listQuery: ReturnType<typeof useListQuery>;
  openKey: string | null;
  open: (key: string | null) => void;
  focusKey: string | null;
  setFocusKey: (k: string | null) => void;
  selected: Set<string>;
  toggleSelect: (k: string, range?: boolean) => void;
  setSelected: (s: Set<string>) => void;
  mobileView: MobileView;
  setMobileView: (v: MobileView) => void;
  /** uids die net live binnenkwamen (voor de animatie). */
  arrived: Set<number>;
  markArrived: (uids: number[]) => void;
  act: Actions;
}

interface Actions {
  archive: (rows: Row[]) => void;
  trash: (rows: Row[]) => void;
  spam: (rows: Row[], spam: boolean) => void;
  move: (rows: Row[], to: string) => void;
  setSeen: (rows: Row[], seen: boolean) => void;
  setFlagged: (rows: Row[], flagged: boolean) => void;
  /** Eén bericht (in een gesprek) een vlag geven of weghalen. */
  flagMessage: (uid: number, flag: "\\Seen" | "\\Flagged", on: boolean) => void;
}

const Ctx = createContext<MailCtx | null>(null);
export function useMail(): MailCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useMail buiten MailProvider");
  return c;
}

function useListQuery(folder: string, search: string | null) {
  return wm.messages.list.useInfiniteQuery(
    { folder, search, limit: PAGE_SIZE },
    { getNextPageParam: (p) => p.nextCursor, initialCursor: null, staleTime: 15_000 },
  );
}

/** Pagina's → rijen (gesprekken of losse berichten). */
export function buildRows(pages: WebmailMessagePage[] | undefined, conversations: boolean): Row[] {
  if (!pages) return [];
  const seen = new Set<number>();
  const all: WebmailMessageSummary[] = [];
  for (const p of pages)
    for (const m of p.items) {
      if (seen.has(m.uid)) continue;
      seen.add(m.uid);
      all.push(m);
    }
  all.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  const groups = new Map<string, WebmailMessageSummary[]>();
  const order: string[] = [];
  for (const m of all) {
    const k = conversations ? m.threadId : `uid:${m.uid}`;
    const g = groups.get(k);
    if (g) g.push(m);
    else {
      groups.set(k, [m]);
      order.push(k);
    }
  }
  return order.map((k) => {
    const msgs = groups.get(k)!;
    const parts: Array<{ name: string | null; address: string }> = [];
    for (const m of [...msgs].reverse()) if (m.from && !parts.some((p) => p.address === m.from!.address)) parts.push(m.from);
    return {
      key: k,
      threadId: msgs[0]!.threadId,
      messages: msgs,
      latest: msgs[0]!,
      unseen: msgs.filter((m) => !m.seen).length,
      flagged: msgs.some((m) => m.flagged),
      hasAttachments: msgs.some((m) => m.hasAttachments),
      participants: parts,
    };
  });
}

const uidsOf = (rows: Row[]) => rows.flatMap((r) => r.messages.map((m) => m.uid));

export function MailProvider({ me, children, initialFolder = "INBOX" }: { me: WebmailMe; children: ReactNode; initialFolder?: string }) {
  const t = useT().webmail;
  const toast = useToast();
  const utils = wm.useUtils();
  const foldersQ = wm.folders.list.useQuery(undefined, { staleTime: 30_000, refetchInterval: 120_000 });
  const settingsQ = wm.settings.get.useQuery(undefined, { staleTime: 5 * 60_000 });
  const folders = useMemo(() => foldersQ.data ?? [], [foldersQ.data]);
  const [folder, setFolderState] = useState(initialFolder);
  const [search, setSearchState] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [mobileView, setMobileView] = useState<MobileView>("list");
  const [arrived, setArrived] = useState<Set<number>>(new Set());
  const lastToggled = useRef<string | null>(null);

  const listQuery = useListQuery(folder, search);
  const conversations = settingsQ.data?.conversationView ?? true;
  const rows = useMemo(() => buildRows(listQuery.data?.pages, conversations), [listQuery.data, conversations]);
  const folderInfo = folders.find((f) => f.name === folder);
  const folderByRole = useCallback((r: WebmailFolderRole) => folders.find((f) => f.role === r), [folders]);

  const setFolder = useCallback((name: string) => {
    setFolderState(name);
    setSearchState(null);
    setOpenKey(null);
    setFocusKey(null);
    setSelected(new Set());
    setMobileView("list");
  }, []);
  const setSearch = useCallback((q: string | null) => {
    setSearchState(q && q.trim() ? q.trim() : null);
    setOpenKey(null);
    setSelected(new Set());
  }, []);
  const open = useCallback((key: string | null) => {
    setOpenKey(key);
    if (key) {
      setFocusKey(key);
      setMobileView("reader");
    } else setMobileView("list");
  }, []);

  const toggleSelect = useCallback(
    (k: string, range?: boolean) => {
      setSelected((prev) => {
        const next = new Set(prev);
        if (range && lastToggled.current) {
          const a = rows.findIndex((r) => r.key === lastToggled.current);
          const b = rows.findIndex((r) => r.key === k);
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a < b ? [a, b] : [b, a];
            for (let i = lo; i <= hi; i++) next.add(rows[i]!.key);
            return next;
          }
        }
        if (next.has(k)) next.delete(k);
        else next.add(k);
        lastToggled.current = k;
        return next;
      });
    },
    [rows],
  );

  const markArrived = useCallback((uids: number[]) => {
    setArrived((s) => new Set([...s, ...uids]));
    setTimeout(() => setArrived((s) => new Set([...s].filter((u) => !uids.includes(u)))), 2500);
  }, []);

  // ---------- optimistische cache-updates ----------
  const listInput = { folder, search, limit: PAGE_SIZE };
  const patchList = (fn: (m: WebmailMessageSummary) => WebmailMessageSummary | null) => {
    utils.messages.list.setInfiniteData(listInput, (d) =>
      d
        ? {
            ...d,
            pages: d.pages.map((p) => ({
              ...p,
              items: p.items.flatMap((m) => {
                const r = fn(m);
                return r ? [r] : [];
              }),
            })),
          }
        : d,
    );
  };
  const patchCounts = (name: string, dUnseen: number, dTotal = 0) =>
    utils.folders.list.setData(undefined, (fs) => fs?.map((f) => (f.name === name ? { ...f, unseen: Math.max(0, f.unseen + dUnseen), total: Math.max(0, f.total + dTotal) } : f)));
  const refresh = () => {
    void utils.messages.list.invalidate();
    void utils.folders.list.invalidate();
  };
  const fail = (e: unknown) => {
    const i = errorInfo(e);
    toast.show({ text: i.message === "MAIL_NOT_RUNNING" ? t.errors.notRunning : t.actions.failed, tone: "error" });
    refresh();
  };

  /** Rijen uit de lijst halen en de focus naar de volgende rij zetten (zoals Gmail). */
  const removeRows = (rs: Row[]) => {
    const keys = new Set(rs.map((r) => r.key));
    const uids = new Set(uidsOf(rs));
    const idx = rows.findIndex((r) => keys.has(r.key));
    const rest = rows.filter((r) => !keys.has(r.key));
    const nextRow = rest[Math.min(Math.max(idx, 0), rest.length - 1)];
    const unseen = rs.reduce((n, r) => n + r.unseen, 0);
    patchList((m) => (uids.has(m.uid) ? null : m));
    patchCounts(folder, -unseen, -uids.size);
    setSelected((s) => new Set([...s].filter((k) => !keys.has(k))));
    if (openKey && keys.has(openKey)) {
      // Op desktop het volgende gesprek openen; op mobiel terug naar de lijst.
      const desktop = typeof window !== "undefined" && window.matchMedia?.("(min-width: 768px)").matches;
      setOpenKey(desktop && nextRow ? nextRow.key : null);
      if (!desktop) setMobileView("list");
    }
    setFocusKey(nextRow?.key ?? null);
  };

  const archiveM = wm.messages.archive.useMutation({ onError: fail, onSettled: () => void utils.folders.list.invalidate() });
  const deleteM = wm.messages.delete.useMutation({ onError: fail, onSettled: () => void utils.folders.list.invalidate() });
  const moveM = wm.messages.move.useMutation({ onError: fail, onSettled: () => void utils.folders.list.invalidate() });
  const spamM = wm.messages.markSpam.useMutation({ onError: fail, onSettled: () => void utils.folders.list.invalidate() });
  const hamM = wm.messages.markHam.useMutation({ onError: fail, onSettled: () => void utils.folders.list.invalidate() });
  const flagsM = wm.messages.flags.useMutation({ onError: fail });

  const role = folderInfo?.role ?? (folder.toUpperCase() === "INBOX" ? "inbox" : null);
  const nameOf = (n: string) => {
    const f = folders.find((x) => x.name === n);
    return f?.role ? t.roles[f.role] : (f?.displayName ?? n);
  };

  const act: Actions = {
    archive: (rs) => {
      if (!rs.length) return;
      removeRows(rs);
      archiveM.mutate({ folder, uids: uidsOf(rs) });
      toast.show({ text: t.actions.archived(rs.length), testId: "webmail-toast-archived" });
    },
    trash: (rs) => {
      if (!rs.length) return;
      removeRows(rs);
      const permanent = role === "trash" || role === "junk";
      deleteM.mutate({ folder, uids: uidsOf(rs) });
      toast.show({ text: permanent ? t.actions.deletedForever(rs.length) : t.actions.deleted(rs.length) });
    },
    spam: (rs, spam) => {
      if (!rs.length) return;
      removeRows(rs);
      (spam ? spamM : hamM).mutate({ folder, uids: uidsOf(rs) });
      toast.show({ text: spam ? t.actions.spammed : t.actions.hammed });
    },
    move: (rs, to) => {
      if (!rs.length || to === folder) return;
      removeRows(rs);
      moveM.mutate({ folder, uids: uidsOf(rs), to });
      toast.show({ text: t.actions.moved(nameOf(to)) });
    },
    setSeen: (rs, seen) => {
      const ms = rs.flatMap((r) => r.messages).filter((m) => m.seen !== seen);
      if (!ms.length) return;
      const uids = new Set(ms.map((m) => m.uid));
      patchList((m) => (uids.has(m.uid) ? { ...m, seen, flags: seen ? [...new Set([...m.flags, "\\Seen"])] : m.flags.filter((f) => f !== "\\Seen") } : m));
      patchCounts(folder, seen ? -ms.length : ms.length);
      flagsM.mutate({ folder, uids: [...uids], add: seen ? ["\\Seen"] : [], remove: seen ? [] : ["\\Seen"] });
    },
    setFlagged: (rs, flagged) => {
      // Ster op een gesprek = op het nieuwste bericht; ster weg = van alle berichten.
      const ms = flagged ? rs.map((r) => r.latest).filter((m) => !m.flagged) : rs.flatMap((r) => r.messages).filter((m) => m.flagged);
      if (!ms.length) return;
      const uids = new Set(ms.map((m) => m.uid));
      patchList((m) => (uids.has(m.uid) ? { ...m, flagged } : m));
      flagsM.mutate({ folder, uids: [...uids], add: flagged ? ["\\Flagged"] : [], remove: flagged ? [] : ["\\Flagged"] });
    },
    flagMessage: (uid, flag, on) => {
      patchList((m) => (m.uid === uid ? (flag === "\\Seen" ? { ...m, seen: on } : { ...m, flagged: on }) : m));
      if (flag === "\\Seen") patchCounts(folder, on ? -1 : 1);
      flagsM.mutate({ folder, uids: [uid], add: on ? [flag] : [], remove: on ? [] : [flag] });
    },
  };

  const value: MailCtx = {
    me,
    settings: settingsQ.data,
    folders,
    folder,
    folderInfo,
    role,
    setFolder,
    folderByRole,
    search,
    setSearch,
    rows,
    listQuery,
    openKey,
    open,
    focusKey,
    setFocusKey,
    selected,
    toggleSelect,
    setSelected,
    mobileView,
    setMobileView,
    arrived,
    markArrived,
    act,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Naam van een map voor weergave (speciale mappen vertaald). */
export function useFolderLabel() {
  const t = useT().webmail;
  return (f: WebmailFolder | undefined, fallback = "") => (f ? (f.role ? t.roles[f.role] : f.displayName) : fallback);
}
