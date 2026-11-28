"use client";
import { Archive, FilePen, Folder, FolderPlus, Inbox, Mails, OctagonAlert, PenSquare, Send, Star, Trash2, type LucideIcon } from "lucide-react";
import { useState } from "react";
import { QuotaBar } from "@/app/_components/mail/primitives";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { Button } from "@/app/_components/ui/button";
import { Input } from "@/app/_components/ui/input";
import { errorInfo } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { useMail, useFolderLabel } from "./store";
import { wm } from "./trpc";
import { formatSize } from "./lib/mail-utils";
import type { WebmailFolder, WebmailFolderRole } from "./types";

export const ROLE_ICON: Record<WebmailFolderRole, LucideIcon> = { inbox: Inbox, drafts: FilePen, sent: Send, junk: OctagonAlert, trash: Trash2, archive: Archive, flagged: Star, all: Mails };
export const folderIcon = (f: WebmailFolder | undefined) => (f?.role ? ROLE_ICON[f.role] : Folder);

/** Mappenlijst. `rail` = smalle variant met alleen iconen (tablet). */
export function Sidebar({ onCompose, rail = false, onNavigate }: { onCompose: () => void; rail?: boolean; onNavigate?: () => void }) {
  const t = useT().webmail;
  const { folders, folder, setFolder, me, setSearch } = useMail();
  const label = useFolderLabel();
  const [creating, setCreating] = useState(false);
  const special = folders.filter((f) => f.role);
  const other = folders.filter((f) => !f.role);
  const usedPct = me.usedBytes != null && me.quotaMb > 0 ? (me.usedBytes / (me.quotaMb * 1024 * 1024)) * 100 : null;

  const item = (f: WebmailFolder, depth = 0) => {
    const Icon = folderIcon(f);
    const active = f.name === folder;
    // Ongelezen tellen alleen in inbox/overige mappen; concepten tonen het totaal (zoals Gmail).
    const count = f.role === "drafts" ? f.total : f.role === "sent" || f.role === "trash" || f.role === "archive" || f.role === "all" ? 0 : f.unseen;
    const name = label(f);
    return (
      <li key={f.name}>
        <button
          type="button"
          onClick={() => {
            setFolder(f.name);
            setSearch(null);
            onNavigate?.();
          }}
          aria-current={active ? "page" : undefined}
          title={rail ? name : undefined}
          aria-label={rail ? `${name}${count ? `, ${t.nav.unread(count)}` : ""}` : undefined}
          data-testid={`webmail-folder-${f.role ?? f.name}`}
          className={cn(
            "group relative flex w-full items-center gap-3 rounded-xl text-left text-sm transition-colors",
            rail ? "size-11 justify-center" : "h-9 px-3",
            active ? "bg-primary/12 font-semibold text-foreground" : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
          )}
          style={!rail && depth ? { paddingLeft: `${0.75 + depth * 0.9}rem` } : undefined}
        >
          {active && !rail && <span aria-hidden className="absolute inset-y-2 left-0 w-[3px] rounded-full bg-primary" />}
          <Icon aria-hidden className={cn("size-[18px] shrink-0", active ? "text-primary" : "text-muted-foreground group-hover:text-foreground")} strokeWidth={active ? 2.2 : 1.8} />
          {!rail && <span className="min-w-0 flex-1 truncate">{name}</span>}
          {count > 0 &&
            (rail ? (
              <span data-testid="webmail-folder-count" className="absolute right-1 top-1 grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-[10px] font-bold leading-none text-primary-foreground tabular-nums">{count > 99 ? "99+" : count}</span>
            ) : (
              <span
                className={cn("ml-auto shrink-0 text-xs tabular-nums", f.role === "drafts" ? "text-muted-foreground" : "rounded-full bg-primary/15 px-2 py-0.5 font-semibold text-primary")}
                data-testid="webmail-folder-count"
                aria-label={t.nav.unread(count)}
              >
                {count}
              </span>
            ))}
        </button>
      </li>
    );
  };

  const depthOf = (f: WebmailFolder) => (f.delimiter ? f.name.split(f.delimiter).length - 1 : 0);

  return (
    <nav aria-label={t.nav.folders} className={cn("flex h-full min-h-0 flex-col", rail ? "items-center px-2" : "px-3")}>
      <div className={cn("pb-3 pt-1", rail ? "" : "px-0.5")}>
        <button
          type="button"
          onClick={onCompose}
          data-testid="webmail-compose"
          aria-label={rail ? t.nav.compose : undefined}
          title={`${t.nav.compose} (c)`}
          className={cn(
            "group flex items-center gap-2.5 rounded-2xl bg-primary font-semibold text-primary-foreground shadow-md shadow-primary/25 transition-[filter,transform,box-shadow] hover:shadow-lg hover:shadow-primary/30 hover:brightness-110 active:scale-[0.98]",
            rail ? "size-12 justify-center" : "h-12 w-full px-4 text-[15px]",
          )}
        >
          <PenSquare className="size-[18px]" />
          {!rail && (
            <>
              <span>{t.nav.compose}</span>
              <kbd className="ml-auto hidden rounded-md bg-white/15 px-1.5 py-0.5 font-sans text-[11px] font-medium opacity-80 md:inline">C</kbd>
            </>
          )}
        </button>
      </div>
      <div className="wm-scroll -mx-1 min-h-0 flex-1 overflow-y-auto px-1 pb-3">
        <ul className={cn("space-y-0.5", rail && "flex flex-col items-center")}>{special.map((f) => item(f))}</ul>
        {(other.length > 0 || !rail) && (
          <>
            {!rail ? (
              <div className="mt-5 flex items-center justify-between px-3 pb-1">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80">{t.nav.moreFolders}</span>
                <button type="button" onClick={() => setCreating(true)} aria-label={t.nav.newFolder} title={t.nav.newFolder} className="grid size-7 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground" data-testid="webmail-folder-new">
                  <FolderPlus className="size-4" />
                </button>
              </div>
            ) : (
              <div aria-hidden className="mx-auto my-3 h-px w-6 bg-border" />
            )}
            <ul className={cn("space-y-0.5", rail && "flex flex-col items-center")}>{other.map((f) => item(f, rail ? 0 : depthOf(f)))}</ul>
          </>
        )}
      </div>
      {!rail && (
        <div className="border-t border-border px-3 py-3" data-testid="webmail-quota">
          <QuotaBar pct={usedPct} label={t.nav.quota(formatSize(me.usedBytes ?? 0), formatSize(me.quotaMb * 1024 * 1024))} />
          <p className="mt-2 text-xs text-muted-foreground tabular-nums">{me.usedBytes != null ? t.nav.quota(formatSize(me.usedBytes), me.quotaMb > 0 ? formatSize(me.quotaMb * 1024 * 1024) : "∞") : t.nav.quotaUnknown}</p>
        </div>
      )}
      <NewFolderDialog open={creating} onOpenChange={setCreating} />
    </nav>
  );
}

function NewFolderDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const t = useT();
  const w = t.webmail;
  const utils = wm.useUtils();
  const { setFolder } = useMail();
  const [name, setName] = useState("");
  const create = wm.folders.create.useMutation({
    onSuccess: async () => {
      await utils.folders.list.invalidate();
      setFolder(name.trim());
      onOpenChange(false);
      setName("");
    },
  });
  const e = create.error ? errorInfo(create.error) : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t.common.close}>
        <DialogTitle className="text-lg font-semibold">{w.nav.newFolder}</DialogTitle>
        <DialogDescription className="sr-only">{w.nav.newFolderName}</DialogDescription>
        <form
          className="mt-4 space-y-4"
          onSubmit={(ev) => {
            ev.preventDefault();
            if (name.trim()) create.mutate({ name: name.trim() });
          }}
        >
          <Input autoFocus value={name} onChange={(ev) => setName(ev.target.value)} placeholder={w.nav.newFolderName} aria-label={w.nav.newFolderName} maxLength={200} data-testid="webmail-folder-name" />
          {e && <p className="text-sm text-destructive">{e.message === "WEBMAIL_FOLDER_EXISTS" ? w.nav.folderExists : w.actions.failed}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              {t.common.cancel}
            </Button>
            <Button type="submit" disabled={!name.trim() || create.isPending}>
              {w.nav.newFolderCreate}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
