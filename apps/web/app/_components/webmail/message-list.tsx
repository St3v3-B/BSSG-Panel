"use client";
import { Archive, Check, Mail, MailOpen, Menu, OctagonAlert, Paperclip, RefreshCw, Star, Trash2, X } from "lucide-react";
import { memo, useEffect, useRef, type MouseEvent } from "react";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { SenderAvatar } from "./avatar";
import { displayName, listTime } from "./lib/mail-utils";
import { MoveMenu } from "./move-menu";
import { useMail, useFolderLabel, type Row } from "./store";
import { folderIcon } from "./sidebar";
import { SearchBox } from "./search";
import { useComposer } from "./composer-context";
import { wm } from "./trpc";

/** Toolbar + lijst + oneindig scrollen. */
export function MessageList({ onOpenNav, ownAddresses }: { onOpenNav: () => void; ownAddresses: Set<string> }) {
  const t = useT().webmail;
  const m = useMail();
  const { rows, listQuery, selected, setSelected, act, role, search, folderInfo } = m;
  const label = useFolderLabel();
  const sentinel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const selRows = rows.filter((r) => selected.has(r.key));
  const allSelected = rows.length > 0 && selRows.length === rows.length;

  useEffect(() => {
    const el = sentinel.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (es) => {
        if (es.some((e) => e.isIntersecting) && listQuery.hasNextPage && !listQuery.isFetchingNextPage) void listQuery.fetchNextPage();
      },
      { root: scroller.current, rootMargin: "400px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [listQuery]);

  // Nieuwe map: bovenaan beginnen.
  useEffect(() => {
    scroller.current?.scrollTo?.({ top: 0 });
  }, [m.folder, search]);

  // Focus (j/k) zichtbaar houden.
  useEffect(() => {
    if (!m.focusKey) return;
    const el = scroller.current?.querySelector<HTMLElement>(`[data-key="${typeof CSS !== "undefined" && CSS.escape ? CSS.escape(m.focusKey) : m.focusKey}"]`);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [m.focusKey]);

  const title = search ? t.search.results(rows.length, !!listQuery.hasNextPage) : label(folderInfo, m.folder);
  const FolderIcon = folderIcon(folderInfo);
  const anyUnread = selRows.some((r) => r.unseen > 0);
  const anyUnflagged = selRows.some((r) => !r.flagged);

  return (
    <section aria-label={t.list.label(label(folderInfo, m.folder))} className="flex h-full min-h-0 flex-col">
      {/* kop: mobiel met menuknop en zoeken */}
      <div className="flex items-center gap-2 px-3 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))] md:hidden">
        <button type="button" onClick={onOpenNav} aria-label={t.nav.openMenu} className="grid size-11 shrink-0 place-items-center rounded-xl text-muted-foreground hover:bg-accent" data-testid="webmail-nav-open">
          <Menu className="size-5" />
        </button>
        <SearchBox className="flex-1" />
      </div>

      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-3 md:h-14 md:px-4">
        {selRows.length > 0 ? (
          <div className="flex w-full animate-fade items-center gap-1" role="toolbar" aria-label={t.list.selected(selRows.length)} data-testid="webmail-bulkbar">
            <button type="button" onClick={() => setSelected(new Set())} aria-label={t.list.clearSelection} className="grid size-9 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground">
              <X className="size-4" />
            </button>
            <span className="mr-auto pl-1 text-sm font-semibold tabular-nums" data-testid="webmail-selected-count">
              {t.list.selected(selRows.length)}
            </span>
            {role !== "archive" && <IconBtn label={t.actions.archive} onClick={() => act.archive(selRows)} icon={Archive} testId="webmail-bulk-archive" />}
            <IconBtn label={role === "trash" || role === "junk" ? t.actions.deleteForever : t.actions.delete} onClick={() => act.trash(selRows)} icon={Trash2} testId="webmail-bulk-delete" />
            <IconBtn label={anyUnread ? t.actions.markRead : t.actions.markUnread} onClick={() => act.setSeen(selRows, anyUnread)} icon={anyUnread ? MailOpen : Mail} testId="webmail-bulk-read" />
            <IconBtn label={anyUnflagged ? t.actions.star : t.actions.unstar} onClick={() => act.setFlagged(selRows, anyUnflagged)} icon={Star} />
            <IconBtn label={role === "junk" ? t.actions.notSpam : t.actions.spam} onClick={() => act.spam(selRows, role !== "junk")} icon={OctagonAlert} className="hidden sm:grid" />
            <MoveMenu onMove={(to) => act.move(selRows, to)} />
          </div>
        ) : (
          <>
            <button
              type="button"
              role="checkbox"
              aria-checked={false}
              aria-label={t.list.selectAll}
              disabled={!rows.length}
              onClick={() => setSelected(new Set(rows.map((r) => r.key)))}
              className="hidden size-9 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 md:grid"
              data-testid="webmail-select-all"
            >
              <span className="size-4 rounded-[5px] border-[1.5px] border-current" />
            </button>
            <h2 className="flex min-w-0 items-center gap-2 pl-1 text-[15px] font-semibold md:text-base" data-testid="webmail-list-title">
              {!search && <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground md:hidden" />}
              <span className="truncate">{title}</span>
              {!search && folderInfo && folderInfo.unseen > 0 && role !== "sent" && role !== "drafts" && (
                <span className="shrink-0 text-xs font-medium text-muted-foreground tabular-nums">{t.nav.unread(folderInfo.unseen)}</span>
              )}
            </h2>
            <div className="ml-auto flex items-center">
              <IconBtn
                label={t.list.refresh}
                onClick={() => void listQuery.refetch()}
                icon={RefreshCw}
                iconClassName={listQuery.isRefetching && !listQuery.isFetchingNextPage ? "animate-spin" : undefined}
                testId="webmail-refresh"
              />
            </div>
          </>
        )}
      </div>

      <div ref={scroller} className="wm-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain" data-testid="webmail-list">
        {listQuery.isPending ? (
          <ListSkeleton />
        ) : listQuery.isError && !rows.length ? (
          <div className="grid h-full place-items-center p-8 text-center">
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">{t.list.error}</p>
              <button type="button" onClick={() => void listQuery.refetch()} className="rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-accent">
                {t.list.retry}
              </button>
            </div>
          </div>
        ) : rows.length === 0 ? (
          <EmptyState kind={search ? "search" : (role ?? "other")} />
        ) : (
          <>
            <ul aria-label={title} className="py-1">
              {rows.map((r) => (
                <ListRow key={r.key} row={r} ownAddresses={ownAddresses} />
              ))}
            </ul>
            <div ref={sentinel} className="flex h-14 items-center justify-center text-xs text-muted-foreground">
              {listQuery.isFetchingNextPage ? t.list.loadingMore : !listQuery.hasNextPage && rows.length > 8 ? <span className="opacity-60">{t.list.end}</span> : null}
            </div>
          </>
        )}
      </div>
      {/* verborgen hulp voor schermlezers */}
      <span className="sr-only" aria-live="polite">
        {allSelected ? t.list.selected(rows.length) : ""}
      </span>
    </section>
  );
}

function IconBtn({ label, onClick, icon: Icon, className, iconClassName, testId }: { label: string; onClick: () => void; icon: typeof Archive; className?: string; iconClassName?: string; testId?: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} data-testid={testId} className={cn("grid size-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground", className)}>
      <Icon className={cn("size-[18px]", iconClassName)} />
    </button>
  );
}

function senderLine(r: Row, own: Set<string>, me: string, role: string | null): string {
  if (role === "sent" || role === "drafts") {
    const to = r.latest.to.map((p) => displayName(p));
    return to.length ? to.slice(0, 3).join(", ") : "—";
  }
  const names = r.participants.map((p) => (own.has(p.address) ? me : displayName(p).split(" ")[0]!));
  if (r.participants.length === 1) return own.has(r.participants[0]!.address) ? me : displayName(r.participants[0]!);
  return names.length > 3 ? `${names[0]} … ${names.slice(-2).join(", ")}` : names.join(", ");
}

const ListRow = memo(function ListRow({ row, ownAddresses }: { row: Row; ownAddresses: Set<string> }) {
  const t = useT().webmail;
  const m = useMail();
  const { openKey, focusKey, selected, toggleSelect, open, act, role, arrived, settings } = m;
  const isOpen = openKey === row.key;
  const isFocus = focusKey === row.key;
  const isSel = selected.has(row.key);
  const unread = row.unseen > 0;
  const lead = role === "sent" || role === "drafts" ? row.latest.to[0] : row.messages.find((x) => x.from && !ownAddresses.has(x.from.address))?.from ?? row.latest.from;
  const subject = row.messages[row.messages.length - 1]!.subject || t.list.noSubject;
  const compact = settings?.density === "compact";
  const isNew = row.messages.some((x) => arrived.has(x.uid));
  const hasDraft = row.messages.some((x) => x.draft);
  const composer = useComposer();
  const utils = wm.useUtils();

  const onClick = (e: MouseEvent) => {
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      e.preventDefault();
      toggleSelect(row.key, e.shiftKey);
      return;
    }
    // Concepten openen meteen in het opstelvenster.
    if (role === "drafts" && row.latest.draft) {
      void utils.messages.get.fetch({ folder: row.latest.folder, uid: row.latest.uid, markSeen: false }).then((msg) => composer.openDraft(msg));
      return;
    }
    open(row.key);
  };
  const stop = (fn: () => void) => (e: MouseEvent) => {
    e.stopPropagation();
    fn();
  };

  return (
    <li
      tabIndex={0}
      aria-current={isOpen ? "true" : undefined}
      aria-label={`${unread ? `${t.list.unread}, ` : ""}${senderLine(row, ownAddresses, t.list.me, role)}: ${subject}`}
      onFocus={(e) => e.target === e.currentTarget && m.setFocusKey(row.key)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        e.stopPropagation();
        open(row.key);
      }}
      data-key={row.key}
      data-testid="webmail-row"
      data-unread={unread ? "true" : "false"}
      data-focus={isFocus ? "true" : undefined}
      onClick={onClick}
      className={cn(
        "group relative mx-1.5 flex cursor-pointer select-none gap-3 rounded-xl px-2.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 md:mx-2",
        compact ? "py-1.5" : "py-2.5",
        isOpen ? "bg-primary/10 dark:bg-primary/14" : isSel ? "bg-primary/8" : "hover:bg-accent/60",
        isFocus && !isOpen && "ring-1 ring-inset ring-primary/40",
        isNew && "wm-arrive",
      )}
    >
      {/* avatar ↔ selectievakje */}
      <button
        type="button"
        role="checkbox"
        aria-checked={isSel}
        aria-label={t.list.select(subject)}
        onClick={stop(() => toggleSelect(row.key))}
        className={cn("relative shrink-0 self-start rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring", compact ? "mt-0" : "mt-0.5")}
        data-testid="webmail-row-select"
      >
        <span className={cn("block transition-opacity", isSel ? "opacity-0" : "md:group-hover:opacity-0")}>
          <SenderAvatar name={lead?.name} address={lead?.address ?? "?"} size={compact ? 28 : 38} />
        </span>
        <span
          aria-hidden
          className={cn(
            "absolute inset-0 grid place-items-center rounded-full border-[1.5px] transition-opacity",
            isSel ? "border-primary bg-primary text-primary-foreground opacity-100" : "border-muted-foreground/50 bg-card opacity-0 md:group-hover:opacity-100",
          )}
        >
          {isSel && <Check className="size-4" strokeWidth={3} />}
        </span>
      </button>

      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          {unread && <span aria-label={t.list.unread} className="mb-0.5 size-2 shrink-0 self-center rounded-full bg-primary" />}
          <span className={cn("min-w-0 truncate text-[14px]", unread ? "font-semibold text-foreground" : "text-foreground/85")}>
            {role === "sent" || role === "drafts" ? <span className="text-muted-foreground">{t.list.to("")}</span> : null}
            {senderLine(row, ownAddresses, t.list.me, role)}
          </span>
          {row.messages.length > 1 && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{row.messages.length}</span>}
          {hasDraft && role !== "drafts" && <span className="shrink-0 text-xs font-medium text-destructive">{t.list.draft}</span>}
          <span className={cn("ml-auto shrink-0 text-xs tabular-nums md:group-hover:invisible", unread ? "font-semibold text-primary" : "text-muted-foreground")}>
            <time dateTime={new Date(row.latest.date).toISOString()}>{listTime(new Date(row.latest.date))}</time>
          </span>
        </div>
        <div className={cn("flex items-center gap-1.5", compact ? "" : "mt-0.5")}>
          <p className="min-w-0 flex-1 truncate text-[13px]">
            <span className={cn(unread ? "font-semibold text-foreground" : "text-foreground/80")}>{subject}</span>
            {row.latest.preview && <span className="text-muted-foreground"> — {row.latest.preview}</span>}
          </p>
          {row.hasAttachments && <Paperclip aria-label={t.list.attachment} className="size-3.5 shrink-0 text-muted-foreground" />}
          <button
            type="button"
            onClick={stop(() => act.setFlagged([row], !row.flagged))}
            aria-label={row.flagged ? t.actions.unstar : t.actions.star}
            aria-pressed={row.flagged}
            className={cn("-m-1 grid size-6 shrink-0 place-items-center rounded-md transition-colors", row.flagged ? "text-amber-400" : "text-muted-foreground/0 group-hover:text-muted-foreground/60 hover:!text-amber-400")}
            data-testid="webmail-row-star"
          >
            <Star className="size-3.5" fill={row.flagged ? "currentColor" : "none"} />
          </button>
        </div>
      </div>

      {/* hover-acties (desktop) */}
      <div
        className="pointer-events-none absolute right-2 top-1.5 hidden items-center gap-0.5 rounded-lg bg-gradient-to-l from-[var(--wm-row-bg)] from-70% to-transparent pl-6 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 md:flex"
        style={{ ["--wm-row-bg" as string]: isOpen ? "color-mix(in oklab, var(--primary) 12%, var(--card))" : "color-mix(in oklab, var(--accent) 60%, var(--card))" }}
      >
        {role !== "archive" && <HoverBtn label={t.actions.archive} icon={Archive} onClick={stop(() => act.archive([row]))} testId="webmail-row-archive" />}
        <HoverBtn label={t.actions.delete} icon={Trash2} onClick={stop(() => act.trash([row]))} testId="webmail-row-delete" />
        <HoverBtn label={unread ? t.actions.markRead : t.actions.markUnread} icon={unread ? MailOpen : Mail} onClick={stop(() => act.setSeen([row], unread))} testId="webmail-row-read" />
      </div>
    </li>
  );
});

function HoverBtn({ label, icon: Icon, onClick, testId }: { label: string; icon: typeof Archive; onClick: (e: MouseEvent) => void; testId?: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} data-testid={testId} className="grid size-8 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground">
      <Icon className="size-4" />
    </button>
  );
}

function ListSkeleton() {
  return (
    <div aria-hidden className="space-y-1 p-2" data-testid="webmail-list-skeleton">
      {Array.from({ length: 9 }, (_, i) => (
        <div key={i} className="flex gap-3 rounded-xl px-2.5 py-3" style={{ opacity: 1 - i * 0.09 }}>
          <div className="skeleton size-[38px] shrink-0 rounded-full" />
          <div className="flex-1 space-y-2 pt-0.5">
            <div className="flex justify-between gap-4">
              <div className="skeleton h-3.5 rounded" style={{ width: `${30 + ((i * 37) % 30)}%` }} />
              <div className="skeleton h-3 w-10 rounded" />
            </div>
            <div className="skeleton h-3 rounded" style={{ width: `${60 + ((i * 23) % 35)}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyState({ kind }: { kind: string }) {
  const t = useT().webmail;
  const [title, text] = t.list.empty[kind] ?? t.list.empty.other!;
  const Icon = kind === "search" ? Mail : kind === "inbox" ? Check : folderIcon(kind === "other" ? undefined : ({ role: kind } as never));
  return (
    <div className="grid h-full min-h-72 place-items-center p-8" data-testid="webmail-empty">
      <div className="max-w-xs animate-rise text-center">
        <div className="relative mx-auto mb-5 grid size-20 place-items-center">
          <div aria-hidden className="absolute inset-0 rounded-full bg-primary/10" />
          <div aria-hidden className="absolute inset-3 rounded-full bg-primary/10" />
          <Icon aria-hidden className="relative size-8 text-primary" strokeWidth={1.75} />
        </div>
        <p className="text-base font-semibold">{title}</p>
        {text && <p className="mt-1.5 text-balance text-sm text-muted-foreground">{text}</p>}
      </div>
    </div>
  );
}
