"use client";
import {
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Ellipsis,
  FileText,
  Forward,
  ImageIcon,
  Mail,
  MailOpen,
  MailX,
  OctagonAlert,
  Paperclip,
  Pencil,
  Reply,
  ReplyAll,
  ShieldAlert,
  Star,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/app/_components/ui/dropdown-menu";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { SenderAvatar } from "./avatar";
import { useComposer } from "./composer-context";
import { Lightbox, isPreviewable } from "./lightbox";
import { displayName, formatSize, fullTime, listTime, relative, shortTime } from "./lib/mail-utils";
import { sanitizeMail, textToHtml, type DeceptiveLink } from "./lib/sanitize";
import { MailFrame } from "./mail-frame";
import { MoveMenu } from "./move-menu";
import { useMail, type Row } from "./store";
import { useWebmailTheme } from "./theme";
import { wm } from "./trpc";
import { useToast } from "./toasts";
import type { WebmailAttachment, WebmailMessage, WebmailMessageSummary } from "./types";

/** Proxy-URL voor externe afbeeldingen (eigen oorsprong, sessiecookie). */
export function imageProxyUrl(origin: string, url: string): string {
  return `${origin}/api/webmail/image-proxy?url=${encodeURIComponent(url)}`;
}

const QUOTE_RE = /class=["'][^"']*gmail_quote|type=["']cite["']|id=["'](divRplyFwdMsg|appendonsend)["']|class=["'][^"']*(moz-cite-prefix|yahoo_quoted)/i;
const HIDE_QUOTES_CSS = `<style>.gmail_quote,blockquote[type=cite],.yahoo_quoted,#divRplyFwdMsg,#divRplyFwdMsg~*,#appendonsend~*,.moz-cite-prefix,.moz-cite-prefix~blockquote,body>blockquote:last-child{display:none!important}</style>`;

export function Reader({ row, ownAddresses, onPrev, onNext }: { row: Row | null; ownAddresses: Set<string>; onPrev?: () => void; onNext?: () => void }) {
  const t = useT().webmail;
  if (!row) {
    return (
      <div className="hidden h-full place-items-center p-8 md:grid" data-testid="webmail-reader-empty">
        <div className="text-center">
          <div className="relative mx-auto mb-5 grid size-24 place-items-center">
            <div aria-hidden className="absolute inset-0 rotate-6 rounded-3xl bg-primary/8" />
            <div aria-hidden className="absolute inset-0 -rotate-6 rounded-3xl border border-border bg-card/60" />
            <Mail aria-hidden className="relative size-9 text-muted-foreground/70" strokeWidth={1.5} />
          </div>
          <p className="font-medium text-foreground/80">{t.reader.empty}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {t.reader.emptyHint.split(/(\bj\b|\bk\b)/).map((p, i) => (p === "j" || p === "k" ? <kbd key={i} className="mx-0.5 rounded-md border border-border bg-muted px-1.5 py-0.5 font-sans text-xs">{p}</kbd> : p))}
          </p>
        </div>
      </div>
    );
  }
  return <ThreadView key={row.key} row={row} ownAddresses={ownAddresses} onPrev={onPrev} onNext={onNext} />;
}

function ThreadView({ row, ownAddresses, onPrev, onNext }: { row: Row; ownAddresses: Set<string>; onPrev?: () => void; onNext?: () => void }) {
  const t = useT().webmail;
  const { act, role, open, folder } = useMail();
  const composer = useComposer();
  // oud → nieuw
  const msgs = useMemo(() => [...row.messages].reverse(), [row.messages]);
  const latest = msgs[msgs.length - 1]!;
  // Uitgeklapt: het nieuwste en alle ongelezen.
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set([latest.uid, ...msgs.filter((m) => !m.seen).map((m) => m.uid)]));
  const [showCollapsed, setShowCollapsed] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  // Gelezen markeren bij openen.
  const markedRef = useRef(false);
  useEffect(() => {
    if (markedRef.current) return;
    markedRef.current = true;
    if (row.unseen > 0) act.setSeen([row], true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    scroller.current?.scrollTo?.({ top: 0 });
  }, [row.key]);

  const subject = msgs[0]!.subject || t.list.noSubject;
  // Bij lange gesprekken: eerste, "N oudere", laatste twee.
  const hideRange = !showCollapsed && msgs.length > 4 ? { from: 1, to: msgs.length - 3 } : null;
  const toggle = (uid: number) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(uid)) n.delete(uid);
      else n.add(uid);
      return n;
    });

  return (
    <article className="flex h-full min-h-0 flex-col" aria-label={subject} data-testid="webmail-reader">
      <div className="flex h-12 shrink-0 items-center gap-0.5 border-b border-border px-2 pt-[env(safe-area-inset-top)] md:h-14 md:px-3 md:pt-0">
        <button type="button" onClick={() => open(null)} aria-label={t.actions.back} className="grid size-10 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground md:hidden" data-testid="webmail-back">
          <ArrowLeft className="size-5" />
        </button>
        {role !== "archive" && <ToolBtn label={`${t.actions.archive} (e)`} icon={Archive} onClick={() => act.archive([row])} testId="webmail-archive" />}
        <ToolBtn label={`${role === "trash" || role === "junk" ? t.actions.deleteForever : t.actions.delete} (#)`} icon={Trash2} onClick={() => act.trash([row])} testId="webmail-delete" />
        <ToolBtn label={role === "junk" ? t.actions.notSpam : t.actions.spam} icon={role === "junk" ? MailOpen : OctagonAlert} onClick={() => act.spam([row], role !== "junk")} testId="webmail-spam" />
        <MoveMenu onMove={(to) => act.move([row], to)} />
        <span aria-hidden className="mx-1 h-5 w-px bg-border" />
        <ToolBtn label={`${t.actions.markUnread} (u)`} icon={Mail} onClick={() => act.setSeen([row], false)} testId="webmail-unread" />
        <ToolBtn
          label={`${row.flagged ? t.actions.unstar : t.actions.star} (s)`}
          icon={Star}
          onClick={() => act.setFlagged([row], !row.flagged)}
          active={row.flagged}
          testId="webmail-star"
        />
        <div className="ml-auto hidden items-center md:flex">
          <ToolBtn label={`${t.actions.prev} (k)`} icon={ChevronUp} onClick={() => onPrev?.()} disabled={!onPrev} />
          <ToolBtn label={`${t.actions.next} (j)`} icon={ChevronDown} onClick={() => onNext?.()} disabled={!onNext} />
        </div>
      </div>

      <div ref={scroller} className="wm-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto max-w-4xl px-3 pb-10 pt-5 md:px-6 md:pt-6">
          <header className="mb-5 flex items-start gap-3 px-1">
            <h1 className="min-w-0 flex-1 text-balance text-xl font-semibold leading-tight tracking-tight md:text-[22px]" data-testid="webmail-subject">
              {subject}
            </h1>
            {msgs.length > 1 && <span className="mt-1 shrink-0 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">{t.reader.messages(msgs.length)}</span>}
          </header>
          {role === "junk" && (
            <div className="mb-4 flex items-center gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-2.5 text-sm">
              <OctagonAlert aria-hidden className="size-4 shrink-0 text-warning" />
              <span className="flex-1">{t.reader.spamNotice}</span>
              <button type="button" onClick={() => act.spam([row], false)} className="rounded-lg px-2 py-1 font-medium text-foreground hover:bg-warning/15">
                {t.actions.notSpam}
              </button>
            </div>
          )}
          <div className="space-y-3">
            {msgs.map((m, i) => {
              if (hideRange && i >= hideRange.from && i <= hideRange.to) {
                if (i !== hideRange.from) return null;
                return (
                  <button
                    key="collapsed"
                    type="button"
                    onClick={() => setShowCollapsed(true)}
                    className="relative flex w-full items-center justify-center py-1"
                    data-testid="webmail-collapsed"
                  >
                    <span aria-hidden className="absolute inset-x-6 top-1/2 h-px bg-border" />
                    <span className="relative rounded-full border border-border bg-card px-3.5 py-1 text-xs font-medium text-muted-foreground shadow-sm transition-colors hover:text-foreground">
                      {t.reader.collapsed(hideRange.to - hideRange.from + 1)}
                    </span>
                  </button>
                );
              }
              return <MessageCard key={m.uid} summary={m} folder={folder} expanded={expanded.has(m.uid)} onToggle={() => toggle(m.uid)} ownAddresses={ownAddresses} isLast={i === msgs.length - 1} />;
            })}
          </div>
          {/* snel antwoorden */}
          <div className="mt-6 flex flex-wrap gap-2 px-1">
            <QuickBtn icon={Reply} label={t.actions.reply} onClick={() => composer.openReply("reply", latest)} testId="webmail-reply" />
            {(latest.to.length + latest.cc.length > 1 || (latest.from && ownAddresses.has(latest.from.address))) && (
              <QuickBtn icon={ReplyAll} label={t.actions.replyAll} onClick={() => composer.openReply("replyAll", latest)} testId="webmail-reply-all" />
            )}
            <QuickBtn icon={Forward} label={t.actions.forward} onClick={() => composer.openReply("forward", latest)} testId="webmail-forward" />
          </div>
        </div>
      </div>
    </article>
  );
}

function QuickBtn({ icon: Icon, label, onClick, testId }: { icon: typeof Reply; label: string; onClick: () => void; testId?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className="inline-flex h-10 items-center gap-2 rounded-full border border-border bg-card/60 px-4 text-sm font-medium shadow-xs transition-[background-color,border-color,transform] hover:border-primary/40 hover:bg-primary/8 active:scale-[0.98]"
    >
      <Icon className="size-4 text-muted-foreground" />
      {label}
    </button>
  );
}

function ToolBtn({ label, icon: Icon, onClick, disabled, active, testId }: { label: string; icon: typeof Reply; onClick: () => void; disabled?: boolean; active?: boolean; testId?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={active}
      data-testid={testId}
      className={cn("grid size-10 place-items-center rounded-lg transition-colors hover:bg-accent disabled:opacity-35 md:size-9", active ? "text-amber-400" : "text-muted-foreground hover:text-foreground")}
    >
      <Icon className="size-[18px]" fill={active ? "currentColor" : "none"} />
    </button>
  );
}

/** Eén bericht in het gesprek: ingeklapt (afzender + preview) of volledig. */
function MessageCard({ summary, folder, expanded, onToggle, ownAddresses, isLast }: { summary: WebmailMessageSummary; folder: string; expanded: boolean; onToggle: () => void; ownAddresses: Set<string>; isLast: boolean }) {
  const t = useT().webmail;
  const q = wm.messages.get.useQuery({ folder, uid: summary.uid, markSeen: false }, { enabled: expanded, staleTime: 5 * 60_000 });
  const from = summary.from;
  const fromMe = !!from && ownAddresses.has(from.address);
  const name = from ? (fromMe ? t.reader.me : displayName(from)) : "—";

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-3 rounded-2xl border border-border bg-card/50 px-4 py-3 text-left transition-colors hover:bg-card"
        data-testid="webmail-card-collapsed"
        aria-expanded={false}
      >
        <SenderAvatar name={from?.name} address={from?.address ?? "?"} size={32} />
        <span className={cn("w-36 shrink-0 truncate text-sm", !summary.seen ? "font-semibold" : "font-medium")}>{name}</span>
        <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{summary.preview}</span>
        {summary.hasAttachments && <Paperclip aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{listTime(new Date(summary.date))}</span>
      </button>
    );
  }

  return (
    <section
      className={cn("rounded-2xl border border-border bg-card shadow-card", isLast ? "" : "")}
      aria-label={`${name}: ${summary.subject}`}
      data-testid="webmail-card"
      data-uid={summary.uid}
    >
      <CardHeader summary={summary} message={q.data} onToggle={onToggle} ownAddresses={ownAddresses} />
      <div className="px-3 pb-3 sm:px-4 sm:pb-4 md:px-5 md:pb-5">
        {q.isPending ? (
          <div className="space-y-2.5 py-3" aria-label={t.reader.loading}>
            {[92, 80, 86, 40].map((w, i) => (
              <div key={i} className="skeleton h-3.5 rounded" style={{ width: `${w}%` }} />
            ))}
          </div>
        ) : q.isError ? (
          <p className="py-4 text-sm text-destructive">{t.reader.error}</p>
        ) : (
          <MessageBody message={q.data} />
        )}
      </div>
    </section>
  );
}

function CardHeader({ summary, message, onToggle, ownAddresses }: { summary: WebmailMessageSummary; message?: WebmailMessage; onToggle: () => void; ownAddresses: Set<string> }) {
  const t = useT().webmail;
  const { act } = useMail();
  const composer = useComposer();
  const [details, setDetails] = useState(false);
  const from = summary.from;
  const fromMe = !!from && ownAddresses.has(from.address);
  const recips = [...summary.to, ...summary.cc];
  const toLine = recips.length === 0 ? "" : recips.length === 1 && ownAddresses.has(recips[0]!.address) ? t.reader.toMe : `${t.reader.to} ${recips.map((p) => (ownAddresses.has(p.address) ? t.reader.me : displayName(p))).join(", ")}`;
  const date = new Date(summary.date);
  return (
    <header className="flex items-start gap-3 px-3 pb-3 pt-3.5 sm:px-4 sm:pt-4 md:px-5">
      <button type="button" onClick={onToggle} aria-expanded aria-label={t.reader.hideDetails} className="shrink-0 rounded-full">
        <SenderAvatar name={from?.name} address={from?.address ?? "?"} size={40} />
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="truncate font-semibold" data-testid="webmail-from-name">
            {from ? (fromMe ? t.reader.me : displayName(from)) : "—"}
          </span>
          {from && <span className="truncate text-sm text-muted-foreground">&lt;{from.address}&gt;</span>}
        </div>
        <button type="button" onClick={() => setDetails((d) => !d)} aria-expanded={details} className="group flex max-w-full items-center gap-1 text-left text-[13px] text-muted-foreground hover:text-foreground">
          <span className="truncate">{toLine}</span>
          <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 transition-transform", details && "rotate-180")} />
        </button>
        {details && (
          <dl className="mt-2 grid animate-fade grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-xl bg-muted/50 p-3 text-[13px]">
            {from && (
              <>
                <dt className="text-muted-foreground">{t.reader.from}</dt>
                <dd className="min-w-0 break-words">{from.name ? `${from.name} <${from.address}>` : from.address}</dd>
              </>
            )}
            {summary.to.length > 0 && (
              <>
                <dt className="text-muted-foreground">{t.reader.to}</dt>
                <dd className="min-w-0 break-words">{summary.to.map((p) => (p.name ? `${p.name} <${p.address}>` : p.address)).join(", ")}</dd>
              </>
            )}
            {summary.cc.length > 0 && (
              <>
                <dt className="text-muted-foreground">{t.reader.cc}</dt>
                <dd className="min-w-0 break-words">{summary.cc.map((p) => p.address).join(", ")}</dd>
              </>
            )}
            {message && message.replyTo.length > 0 && (
              <>
                <dt className="text-muted-foreground">{t.reader.replyTo}</dt>
                <dd className="min-w-0 break-words">{message.replyTo.map((p) => p.address).join(", ")}</dd>
              </>
            )}
            <dt className="text-muted-foreground">{t.reader.date}</dt>
            <dd>{fullTime(date)}</dd>
            {message?.auth && (
              <>
                <dt className="text-muted-foreground">Auth</dt>
                <dd className="flex flex-wrap gap-1.5">
                  {(["spf", "dkim", "dmarc"] as const).map((k) => {
                    const v = message.auth![k];
                    if (!v) return null;
                    const ok = v === "pass";
                    return (
                      <span key={k} className={cn("rounded-md px-1.5 py-0.5 text-[11px] font-semibold uppercase", ok ? "bg-success/15 text-success" : v === "fail" || v === "softfail" || v === "permerror" ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground")}>
                        {k} {v}
                      </span>
                    );
                  })}
                </dd>
              </>
            )}
          </dl>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {message?.unsubscribe && <UnsubscribeButton message={message} />}
        <time dateTime={date.toISOString()} title={fullTime(date)} className="mr-1 hidden whitespace-nowrap text-xs text-muted-foreground sm:inline">
          {Date.now() - date.getTime() < 20 * 3600_000 ? listTime(date) : shortTime(date)} <span className="opacity-70">({relative(date)})</span>
        </time>
        <button
          type="button"
          onClick={() => act.flagMessage(summary.uid, "\\Flagged", !summary.flagged)}
          aria-label={summary.flagged ? t.actions.unstar : t.actions.star}
          aria-pressed={summary.flagged}
          className={cn("hidden size-8 place-items-center rounded-lg hover:bg-accent sm:grid", summary.flagged ? "text-amber-400" : "text-muted-foreground")}
        >
          <Star className="size-4" fill={summary.flagged ? "currentColor" : "none"} />
        </button>
        {summary.draft ? (
          <button type="button" onClick={() => message && composer.openDraft(message)} aria-label={t.reader.editDraft} title={t.reader.editDraft} className="grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground" data-testid="webmail-edit-draft">
            <Pencil className="size-4" />
          </button>
        ) : (
          <button type="button" onClick={() => composer.openReply("reply", summary)} aria-label={t.actions.reply} title={`${t.actions.reply} (r)`} className="grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground">
            <Reply className="size-4" />
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={t.actions.more} className="grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent">
              <Ellipsis className="size-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => composer.openReply("reply", summary)}>
              <Reply />
              {t.actions.reply}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => composer.openReply("replyAll", summary)}>
              <ReplyAll />
              {t.actions.replyAll}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => composer.openReply("forward", summary)}>
              <Forward />
              {t.actions.forward}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => act.flagMessage(summary.uid, "\\Seen", false)}>
              <Mail />
              {t.actions.markUnread}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setDetails(true)}>
              <FileText />
              {t.actions.viewSource}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}

function UnsubscribeButton({ message }: { message: WebmailMessage }) {
  const tc = useT().common;
  const t = useT().webmail;
  const composer = useComposer();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const u = message.unsubscribe!;
  const who = message.from ? displayName(message.from) : "";
  const go = () => {
    setOpen(false);
    if (u.http) {
      window.open(u.http, "_blank", "noopener,noreferrer");
    } else if (u.mailto) {
      const url = new URL(u.mailto);
      const addr = decodeURIComponent(url.pathname);
      composer.openNew({ to: [{ name: null, address: addr }], subject: url.searchParams.get("subject") ?? "unsubscribe", html: url.searchParams.get("body") ?? "" });
    }
    toast.show({ text: t.reader.unsubscribed, tone: "success" });
  };
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="mr-1 hidden h-7 items-center gap-1.5 rounded-full border border-border px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/20 hover:text-foreground sm:inline-flex" data-testid="webmail-unsubscribe">
        <MailX className="size-3.5" />
        {t.reader.unsubscribe}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle className="text-lg font-semibold">{t.reader.unsubscribeTitle}</DialogTitle>
          <DialogDescription className="mt-2 text-sm text-muted-foreground">{t.reader.unsubscribeText(who)}</DialogDescription>
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={() => setOpen(false)} className="h-9 rounded-lg px-4 text-sm hover:bg-accent">
              {tc.cancel}
            </button>
            <button type="button" onClick={go} className="h-9 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:brightness-110" data-testid="webmail-unsubscribe-go">
              {u.http ? t.reader.unsubscribeOpen : t.reader.unsubscribeMail}
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

const FAIL = new Set(["fail", "softfail", "permerror"]);

/** Inhoud: waarschuwingen, afbeeldingenbalk, iframe, bijlagen. */
export function MessageBody({ message }: { message: WebmailMessage }) {
  const t = useT().webmail;
  const { dark } = useWebmailTheme();
  const utils = wm.useUtils();
  const settings = wm.settings.get.useQuery(undefined, { staleTime: 5 * 60_000 });
  const allow = wm.settings.update.useMutation({
    onSuccess: (s) => {
      utils.settings.get.setData(undefined, s);
      void utils.messages.get.invalidate();
    },
  });
  const [showImages, setShowImages] = useState(false);
  const [showQuotes, setShowQuotes] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const allowRemote = showImages || message.externalImagesAllowed;

  const inline = useMemo(() => new Map(message.attachments.filter((a) => a.contentId).map((a) => [a.contentId!.replace(/^<|>$/g, ""), a])), [message.attachments]);
  const html = message.html ?? (message.text != null ? textToHtml(message.text) : "");
  const hasQuotes = QUOTE_RE.test(html) || (!message.html && /\n\s*>/.test(message.text ?? ""));
  const result = useMemo(
    () =>
      sanitizeMail(html, {
        allowRemote,
        origin,
        dark,
        proxy: (u) => imageProxyUrl(origin, u),
        cid: (id) => {
          const a = inline.get(id);
          return a ? `${origin}${a.downloadUrl}&inline=1` : null;
        },
      }),
    [html, allowRemote, origin, dark, inline],
  );
  const srcdoc = hasQuotes && !showQuotes ? result.srcdoc.replace("</head>", `${HIDE_QUOTES_CSS}</head>`) : result.srcdoc;
  const failed = message.auth ? (["spf", "dkim", "dmarc"] as const).filter((k) => message.auth![k] && FAIL.has(message.auth![k]!)) : [];
  const files = message.attachments.filter((a) => !a.contentId || !inline.has(a.contentId.replace(/^<|>$/g, "")) || !html.includes(`cid:${a.contentId.replace(/^<|>$/g, "")}`));
  const sender = message.from?.address ?? "";
  const onHover = useCallback((h: string | null) => setHover(h), []);
  const paper = !!message.html && result.styled && dark;

  return (
    <div className="space-y-3">
      {failed.length > 0 && (
        <div role="alert" className="flex gap-3 rounded-xl border border-destructive/30 bg-destructive/8 p-3.5 text-sm" data-testid="webmail-auth-warning">
          <ShieldAlert aria-hidden className="mt-0.5 size-5 shrink-0 text-destructive" />
          <div>
            <p className="font-semibold text-destructive">{t.reader.authWarning}</p>
            <p className="mt-0.5 text-foreground/80">{t.reader.authFailed(failed.map((f) => f.toUpperCase()).join(", "))}</p>
          </div>
        </div>
      )}
      {result.deceptive.length > 0 && <DeceptiveBar links={result.deceptive} />}
      {result.blocked > 0 && !allowRemote && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-border bg-muted/50 py-2 pl-3.5 pr-2 text-sm" data-testid="webmail-images-blocked">
          <ImageIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-[1_1_14rem] text-muted-foreground">{t.reader.blockedImages(result.blocked)}</span>
          <div className="flex flex-wrap gap-1">
            <button type="button" onClick={() => setShowImages(true)} className="h-8 rounded-lg bg-primary/12 px-3 font-medium text-primary hover:bg-primary/20" data-testid="webmail-images-show">
              {t.reader.showImages}
            </button>
            {sender && (
              <button
                type="button"
                onClick={() => {
                  const list = settings.data?.externalImagesAllowlist ?? [];
                  setShowImages(true);
                  if (!list.includes(sender)) allow.mutate({ externalImagesAllowlist: [...list, sender] });
                }}
                title={sender}
                className="h-8 rounded-lg px-3 font-medium text-foreground/80 hover:bg-accent"
                data-testid="webmail-images-always"
              >
                {t.reader.alwaysShowShort}
              </button>
            )}
          </div>
        </div>
      )}
      <div className={cn("relative", paper && "rounded-xl bg-white p-3 ring-1 ring-black/5")}>
        <MailFrame srcdoc={srcdoc} title={message.subject || t.list.noSubject} onLinkHover={onHover} />
        {hover && (
          <div className="pointer-events-none fixed bottom-3 left-3 z-40 max-w-[60vw] truncate rounded-lg bg-popover px-2.5 py-1 text-xs text-muted-foreground shadow-pop ring-1 ring-border">{hover}</div>
        )}
      </div>
      {hasQuotes && (
        <button type="button" onClick={() => setShowQuotes((s) => !s)} aria-expanded={showQuotes} aria-label={t.reader.showTrimmed} title={t.reader.showTrimmed} className="grid h-5 w-9 place-items-center rounded-full bg-muted text-muted-foreground hover:bg-accent hover:text-foreground" data-testid="webmail-quotes">
          <Ellipsis className="size-4" />
        </button>
      )}
      {files.length > 0 && <AttachmentGrid files={files} onPreview={(i) => setLightbox(i)} />}
      {lightbox != null && <Lightbox files={files} index={lightbox} onIndex={setLightbox} onClose={() => setLightbox(null)} />}
    </div>
  );
}

function DeceptiveBar({ links }: { links: DeceptiveLink[] }) {
  const t = useT().webmail;
  const first = links[0]!;
  return (
    <div role="alert" className="flex gap-3 rounded-xl border border-warning/35 bg-warning/10 p-3.5 text-sm" data-testid="webmail-deceptive-warning">
      <ShieldAlert aria-hidden className="mt-0.5 size-5 shrink-0 text-warning" />
      <div className="min-w-0">
        <p className="font-semibold">{t.reader.deceptiveTitle}</p>
        <p className="mt-0.5 break-words text-foreground/80">
          {t.reader.deceptive(first.shownHost, first.realHost)}
          {links.length > 1 && ` ${t.reader.deceptiveMore(links.length - 1)}`}
        </p>
      </div>
    </div>
  );
}

function fileKind(a: WebmailAttachment): "image" | "pdf" | "doc" | "other" {
  if (a.contentType.startsWith("image/")) return "image";
  if (a.contentType === "application/pdf") return "pdf";
  if (/word|excel|sheet|presentation|text\//.test(a.contentType)) return "doc";
  return "other";
}

function AttachmentGrid({ files, onPreview }: { files: WebmailAttachment[]; onPreview: (i: number) => void }) {
  const t = useT().webmail;
  return (
    <div className="border-t border-border pt-4">
      <p className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <Paperclip aria-hidden className="size-3.5" />
        {t.reader.attachments(files.length)}
      </p>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))] gap-2.5">
        {files.map((a, i) => {
          const kind = fileKind(a);
          const can = isPreviewable(a);
          return (
            <li key={a.part} className="group relative overflow-hidden rounded-xl border border-border bg-background/50 transition-[border-color,box-shadow] hover:border-primary/40 hover:shadow-sm" data-testid="webmail-attachment">
              <button type="button" onClick={() => (can ? onPreview(i) : window.open(a.downloadUrl, "_blank", "noopener"))} className="block w-full text-left" aria-label={`${can ? t.reader.preview : t.reader.download}: ${a.filename}`}>
                <div className="grid h-24 place-items-center overflow-hidden bg-muted/60">
                  {kind === "image" ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={`${a.downloadUrl}&inline=1`} alt="" loading="lazy" className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
                  ) : (
                    <span className={cn("grid size-11 place-items-center rounded-lg text-[11px] font-bold uppercase text-white shadow-sm", kind === "pdf" ? "bg-[oklch(0.6_0.2_25)]" : kind === "doc" ? "bg-[oklch(0.55_0.15_255)]" : "bg-muted-foreground/60")}>
                      {(a.filename.split(".").pop() ?? "").slice(0, 4) || "file"}
                    </span>
                  )}
                </div>
                <div className="px-3 py-2">
                  <p className="truncate text-[13px] font-medium" title={a.filename}>
                    {a.filename}
                  </p>
                  <p className="text-xs text-muted-foreground tabular-nums">{formatSize(a.size)}</p>
                </div>
              </button>
              <a
                href={a.downloadUrl}
                download={a.filename}
                aria-label={`${t.reader.download}: ${a.filename}`}
                title={t.reader.download}
                className="absolute right-2 top-2 grid size-8 place-items-center rounded-lg bg-background/85 text-foreground opacity-0 shadow-sm backdrop-blur transition-opacity hover:bg-background focus-visible:opacity-100 group-hover:opacity-100"
                data-testid="webmail-attachment-download"
              >
                <ArrowDownIcon />
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ArrowDownIcon() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 4v12m0 0-5-5m5 5 5-5M5 20h14" />
    </svg>
  );
}
