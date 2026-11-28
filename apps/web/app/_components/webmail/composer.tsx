"use client";
import { ChevronDown, Ellipsis, Maximize2, Minimize2, Minus, Paperclip, SendHorizontal, Trash2, Upload, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { isEmptyHtml } from "./compose-utils";
import { useComposer, type ComposeState, type UploadItem } from "./composer-context";
import { EditorArea, Toolbar, useMailEditor } from "./editor";
import { formatSize, isEmail } from "./lib/mail-utils";
import { MailFrame } from "./mail-frame";
import { RecipientField } from "./recipients";
import { sanitizeMail } from "./lib/sanitize";
import { useToast } from "./toasts";
import { wm } from "./trpc";
import { useWebmailTheme } from "./theme";

export const UPLOAD_URL = "/api/webmail/attachments/upload";
const MAX_TOTAL = 25 * 1024 * 1024;

/** Upload met voortgang (XHR); geeft het upload-id terug. */
export function uploadFile(file: File, onProgress: (p: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", UPLOAD_URL);
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) return reject(new Error(String(xhr.status)));
      const r = xhr.response as unknown;
      const one = (Array.isArray(r) ? r[0] : (r as { uploads?: unknown[] })?.uploads?.[0] ?? r) as { id?: string } | undefined;
      if (one?.id) resolve(one.id);
      else reject(new Error("bad response"));
    };
    xhr.onerror = () => reject(new Error("network"));
    const fd = new FormData();
    fd.append("file", file, file.name);
    xhr.send(fd);
  });
}

/** Alle open vensters: rechtsonder naast elkaar (desktop), volledig scherm (mobiel). */
export function ComposerDock() {
  const { windows } = useComposer();
  if (!windows.length) return null;
  const max = windows.find((w) => w.maximized && !w.minimized);
  return (
    <>
      {max && <div aria-hidden className="fixed inset-0 z-40 hidden animate-fade bg-black/40 backdrop-blur-[2px] md:block" />}
      <div className="pointer-events-none fixed inset-0 z-50 flex items-end justify-end gap-3 md:inset-auto md:bottom-0 md:right-4 md:px-0" data-testid="webmail-composer-dock">
        {windows.map((w) => (
          <ComposeWindow key={`${w.id}:${w.rev}`} state={w} />
        ))}
      </div>
    </>
  );
}

function ComposeWindow({ state: s }: { state: ComposeState }) {
  const t = useT();
  const w = t.webmail.compose;
  const c = useComposer();
  const toast = useToast();
  const utils = wm.useUtils();
  const { dark } = useWebmailTheme();
  const saveDraft = wm.compose.saveDraft.useMutation();
  const deleteMsg = wm.messages.delete.useMutation();
  const removeUpload = wm.attachments.remove.useMutation();
  const [draftState, setDraftState] = useState<"idle" | "saving" | "saved" | "error">(s.draftUid ? "saved" : "idle");
  const [showQuote, setShowQuote] = useState(s.kind === "forward");
  const [confirm, setConfirm] = useState<null | "discard" | "nosubject">(null);
  const [dragging, setDragging] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef(s);
  latest.current = s;
  const dirty = useRef(false);

  const set = useCallback((p: Partial<ComposeState>) => {
    dirty.current = true;
    c.update(s.id, p);
  }, [c, s.id]);

  const addFiles = useCallback(
    (files: File[]) => {
      const cur = latest.current;
      const total = cur.uploads.reduce((n, u) => n + u.size, 0) + cur.forwards.reduce((n, f) => n + f.size, 0) + files.reduce((n, f) => n + f.size, 0);
      if (total > MAX_TOTAL) {
        setError(w.tooLarge);
        return;
      }
      setError(null);
      const items: UploadItem[] = files.map((f, i) => ({ key: `${Date.now()}-${i}-${f.name}`, filename: f.name, size: f.size, contentType: f.type || "application/octet-stream", progress: 0, uploadId: null, error: null }));
      dirty.current = true;
      c.update(s.id, (st) => ({ uploads: [...st.uploads, ...items] }));
      items.forEach((it, i) => {
        const patch = (p: Partial<UploadItem>) => c.update(s.id, (st) => ({ uploads: st.uploads.map((u) => (u.key === it.key ? { ...u, ...p } : u)) }));
        uploadFile(files[i]!, (p) => patch({ progress: Math.min(0.99, p) }))
          .then((id) => patch({ uploadId: id, progress: 1 }))
          .catch(() => patch({ error: w.uploadFailed(it.filename) }));
      });
    },
    [c, s.id, w],
  );

  const { editor, insertImages } = useMailEditor({
    initial: s.html,
    placeholder: w.placeholder,
    onChange: (html) => set({ html }),
    onFiles: addFiles,
    autofocus: s.kind === "reply" || s.kind === "replyAll" || (s.kind === "forward" ? false : s.to.length > 0),
  });

  // Handtekening: eigen bewerkbaar veld, gevuld met die van de afzender. Wisselt mee met de afzender (en met
  // later geladen instellingen) zolang de gebruiker hem in dit venster niet heeft aangepast.
  const defaultSig = c.signatureFor(s.from) ?? "";
  const sigEditor = useMailEditor({
    initial: s.signatureEdited ? (s.signatureHtml ?? "") : defaultSig,
    placeholder: w.signaturePlaceholder,
    onChange: (html) => set({ signatureHtml: html, signatureEdited: true }),
    onFiles: addFiles,
    testId: "webmail-signature-editor",
    contentClass: "text-[13px] leading-relaxed text-muted-foreground",
  });
  useEffect(() => {
    const ed = sigEditor.editor;
    if (!ed || latest.current.signatureEdited) return;
    if (ed.getHTML() !== defaultSig && !(ed.isEmpty && !defaultSig)) ed.commands.setContent(defaultSig, { emitUpdate: false });
  }, [defaultSig, sigEditor.editor]);

  // Concept automatisch opslaan (2,5 s na de laatste wijziging).
  const doSave = useCallback(async () => {
    const cur = latest.current;
    if (!dirty.current) return;
    if (!cur.to.length && !cur.cc.length && !cur.subject.trim() && isEmptyHtml(cur.html) && !cur.uploads.length) return;
    dirty.current = false;
    setDraftState("saving");
    try {
      const r = await saveDraft.mutateAsync({
        from: cur.from,
        to: cur.to,
        cc: cur.cc,
        bcc: cur.bcc,
        subject: cur.subject,
        html: cur.html + (cur.quoteHtml ? `<br>${cur.quoteHtml}` : ""),
        text: "",
        inReplyTo: cur.inReplyTo,
        references: cur.references,
        attachmentIds: cur.uploads.filter((u) => u.uploadId).map((u) => u.uploadId!),
        forwardAttachments: cur.forwards.map((f) => ({ folder: f.folder, uid: f.uid, part: f.part })),
        replaceUid: cur.draftUid,
      });
      c.update(cur.id, { draftUid: r.uid });
      setDraftState("saved");
      void utils.folders.list.invalidate();
    } catch {
      dirty.current = true;
      setDraftState("error");
    }
  }, [c, saveDraft, utils]);
  useEffect(() => {
    if (!dirty.current) return;
    const h = setTimeout(() => void doSave(), 2500);
    return () => clearTimeout(h);
  }, [s.to, s.cc, s.bcc, s.subject, s.html, s.uploads, s.from, doSave]);

  const allRecipients = [...s.to, ...s.cc, ...s.bcc];
  const uploading = s.uploads.some((u) => u.progress < 1 && !u.error);

  const trySend = (skipSubject = false) => {
    if (!allRecipients.length) return setError(w.noRecipients);
    const bad = allRecipients.find((r) => !isEmail(r.address));
    if (bad) return setError(w.invalidRecipient(bad.address));
    if (uploading) return;
    if (!skipSubject && !s.subject.trim()) return setConfirm("nosubject");
    setError(null);
    dirty.current = false;
    c.send({ ...latest.current, uploads: latest.current.uploads.filter((u) => u.uploadId) });
  };

  const closeWindow = async () => {
    c.close(s.id);
    if (dirty.current) {
      await doSave();
      toast.show({ text: w.draftSaved });
    }
  };
  const discard = () => {
    setConfirm(null);
    c.close(s.id);
    for (const u of s.uploads) if (u.uploadId) removeUpload.mutate({ id: u.uploadId });
    const drafts = utils.folders.list.getData()?.find((f) => f.role === "drafts");
    if (s.draftUid && drafts) deleteMsg.mutate({ folder: drafts.name, uids: [s.draftUid] }, { onSettled: () => void utils.folders.list.invalidate() });
  };

  const title = s.subject.trim() || w.newMessage;
  const fromOptions = c.identities;
  const quote = s.quoteHtml ? sanitizeMail(s.quoteHtml, { allowRemote: false, origin: typeof window !== "undefined" ? window.location.origin : "", dark, proxy: () => "", cid: () => null }) : null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      trySend();
    }
    if (e.key === "Escape" && !e.defaultPrevented) {
      e.stopPropagation();
      if (s.maximized) set({ maximized: false });
      else c.update(s.id, { minimized: true });
    }
  };

  if (s.minimized) {
    return (
      <div className="wm-pop-in pointer-events-auto hidden w-72 overflow-hidden rounded-t-xl border border-b-0 border-border bg-popover shadow-pop md:block" data-testid="webmail-composer-min">
        <div className="flex h-11 items-center gap-1 pl-4 pr-1.5">
          <button type="button" onClick={() => c.focusWindow(s.id)} className="min-w-0 flex-1 truncate text-left text-sm font-semibold" aria-label={`${w.restore}: ${title}`}>
            {title}
          </button>
          <HeadBtn label={w.restore} onClick={() => c.focusWindow(s.id)}>
            <ChevronDown className="rotate-180" />
          </HeadBtn>
          <HeadBtn label={w.close} onClick={() => void closeWindow()}>
            <X />
          </HeadBtn>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={root}
      role="dialog"
      aria-label={title}
      aria-modal={false}
      onKeyDown={onKeyDown}
      onDragEnter={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging((d) => d + 1);
        }
      }}
      onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
      onDragLeave={() => setDragging((d) => Math.max(0, d - 1))}
      onDrop={(e) => {
        setDragging(0);
        // De editor handelt zijn eigen drops af (inline afbeeldingen); elders worden het bijlagen.
        if (e.defaultPrevented) return;
        const files = [...e.dataTransfer.files];
        if (files.length) {
          e.preventDefault();
          addFiles(files);
        }
      }}
      className={cn(
        "wm-pop-in pointer-events-auto relative flex flex-col overflow-hidden border-border bg-popover text-popover-foreground shadow-pop",
        "fixed inset-0 pt-[env(safe-area-inset-top)] md:static md:inset-auto md:rounded-t-2xl md:border md:border-b-0 md:pt-0",
        s.maximized ? "md:fixed md:inset-x-[max(2rem,calc((100vw-72rem)/2))] md:bottom-6 md:top-6 md:z-50 md:rounded-2xl md:border-b" : "md:h-[min(640px,calc(100dvh-5rem))] md:w-[min(580px,calc(100vw-2rem))]",
      )}
      data-testid="webmail-composer"
    >
      {/* kop */}
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border bg-muted/40 pl-4 pr-1.5 md:h-11">
        <p className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</p>
        <span className="mr-1 shrink-0 text-xs text-muted-foreground" aria-live="polite" data-testid="webmail-draft-state">
          {draftState === "saving" ? w.savingDraft : draftState === "saved" ? w.draftSaved : draftState === "error" ? w.draftFailed : ""}
        </span>
        <HeadBtn label={w.minimize} onClick={() => c.update(s.id, { minimized: true, maximized: false })} className="hidden md:grid">
          <Minus />
        </HeadBtn>
        <HeadBtn label={s.maximized ? w.unmaximize : w.maximize} onClick={() => set({ maximized: !s.maximized })} className="hidden md:grid">
          {s.maximized ? <Minimize2 /> : <Maximize2 />}
        </HeadBtn>
        <HeadBtn label={w.close} onClick={() => void closeWindow()} testId="webmail-composer-close">
          <X />
        </HeadBtn>
      </div>

      {/* velden */}
      <div className="shrink-0">
        {fromOptions.length > 1 && (
          <div className="flex min-h-11 items-center gap-2 border-b border-border px-4">
            <label htmlFor={`${s.id}-from`} className="w-12 shrink-0 text-sm text-muted-foreground">
              {w.from}
            </label>
            <select
              id={`${s.id}-from`}
              value={s.from}
              onChange={(e) => set({ from: e.target.value })}
              className="h-9 min-w-0 flex-1 cursor-pointer truncate bg-transparent text-sm outline-none"
              data-testid="webmail-from"
            >
              {fromOptions.map((i) => (
                <option key={i.address} value={i.address}>
                  {i.name ? `${i.name} <${i.address}>` : i.address}
                </option>
              ))}
            </select>
          </div>
        )}
        <RecipientField
          label={w.to}
          value={s.to}
          onChange={(to) => set({ to })}
          suggestions={c.knownAddresses}
          autoFocus={s.kind === "new" || s.kind === "forward"}
          testId="webmail-to"
          trailing={
            <div className="mt-1 flex shrink-0 gap-0.5">
              {!s.showCc && (
                <button type="button" onClick={(e) => (e.stopPropagation(), set({ showCc: true }))} className="h-7 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground" data-testid="webmail-add-cc">
                  {w.addCc}
                </button>
              )}
              {!s.showBcc && (
                <button type="button" onClick={(e) => (e.stopPropagation(), set({ showBcc: true }))} className="h-7 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground" data-testid="webmail-add-bcc">
                  {w.addBcc}
                </button>
              )}
            </div>
          }
        />
        {s.showCc && <RecipientField label={w.cc} value={s.cc} onChange={(cc) => set({ cc })} suggestions={c.knownAddresses} autoFocus={!s.cc.length} testId="webmail-cc" />}
        {s.showBcc && <RecipientField label={w.bcc} value={s.bcc} onChange={(bcc) => set({ bcc })} suggestions={c.knownAddresses} autoFocus={!s.bcc.length} testId="webmail-bcc" />}
        <div className="flex min-h-11 items-center border-b border-border px-4">
          <input
            value={s.subject}
            onChange={(e) => set({ subject: e.target.value })}
            placeholder={w.subject}
            aria-label={w.subject}
            maxLength={998}
            className="h-10 w-full bg-transparent text-sm font-medium outline-none placeholder:font-normal placeholder:text-muted-foreground"
            data-testid="webmail-subject-input"
          />
        </div>
      </div>

      {/* tekst */}
      <div className="wm-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3" onClick={(e) => e.target === e.currentTarget && editor?.commands.focus("end")}>
        <EditorArea editor={editor} />
        <div className="mt-3 border-t border-dashed border-border pt-2" aria-label={w.signature} data-testid="webmail-signature">
          <span className="mb-1 block select-none text-[11px] uppercase tracking-wider text-muted-foreground opacity-70">{w.signature}</span>
          <EditorArea editor={sigEditor.editor} />
        </div>
        {quote && (
          <div className="mt-3">
            <button type="button" onClick={() => setShowQuote((v) => !v)} aria-expanded={showQuote} aria-label={t.webmail.reader.showTrimmed} title={t.webmail.reader.showTrimmed} className="grid h-5 w-9 place-items-center rounded-full bg-muted text-muted-foreground hover:bg-accent hover:text-foreground">
              <Ellipsis className="size-4" />
            </button>
            {showQuote && (
              <div className="mt-2 animate-fade rounded-lg border border-border/70 p-2 opacity-90">
                <MailFrame srcdoc={quote.srcdoc} title={w.quote} />
              </div>
            )}
          </div>
        )}
      </div>

      {/* bijlagen */}
      {(s.uploads.length > 0 || s.forwards.length > 0) && (
        <ul className="flex max-h-28 shrink-0 flex-wrap gap-2 overflow-y-auto border-t border-border px-4 py-2.5" aria-label={t.webmail.reader.attachments(s.uploads.length + s.forwards.length)}>
          {s.forwards.map((f) => (
            <FileChip key={f.key} name={f.filename} size={f.size} progress={1} onRemove={() => set({ forwards: s.forwards.filter((x) => x.key !== f.key) })} />
          ))}
          {s.uploads.map((u) => (
            <FileChip
              key={u.key}
              name={u.filename}
              size={u.size}
              progress={u.progress}
              error={u.error}
              onRemove={() => {
                if (u.uploadId) removeUpload.mutate({ id: u.uploadId });
                set({ uploads: s.uploads.filter((x) => x.key !== u.key) });
              }}
            />
          ))}
        </ul>
      )}

      {error && (
        <p role="alert" className="shrink-0 border-t border-destructive/20 bg-destructive/8 px-4 py-2 text-sm text-destructive" data-testid="webmail-compose-error">
          {error}
        </p>
      )}

      {/* voet */}
      <div className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
        <div className="flex overflow-hidden rounded-xl shadow-sm shadow-primary/25">
          <button
            type="button"
            onClick={() => trySend()}
            disabled={uploading}
            className="flex h-10 items-center gap-2 bg-primary pl-4 pr-4 text-sm font-semibold text-primary-foreground transition-[filter] hover:brightness-110 disabled:opacity-60"
            title={`${w.send} (${w.sendShortcut})`}
            data-testid="webmail-send"
          >
            {w.send}
            <SendHorizontal className="size-4" />
          </button>
        </div>
        <Toolbar editor={editor} onPickImage={() => imageInput.current?.click()} className="min-w-0 flex-1" />
        <button type="button" onClick={() => fileInput.current?.click()} aria-label={w.attach} title={w.attach} className="grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground" data-testid="webmail-attach">
          <Paperclip className="size-[18px]" />
        </button>
        <button type="button" onClick={() => setConfirm("discard")} aria-label={w.discard} title={w.discard} className="grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive" data-testid="webmail-discard">
          <Trash2 className="size-[18px]" />
        </button>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => (addFiles([...(e.target.files ?? [])]), (e.target.value = ""))} data-testid="webmail-file-input" />
        <input ref={imageInput} type="file" accept="image/*" multiple hidden onChange={(e) => (insertImages([...(e.target.files ?? [])]), (e.target.value = ""))} />
      </div>

      {dragging > 0 && (
        <div className="pointer-events-none absolute inset-2 z-10 grid animate-fade place-items-center rounded-xl border-2 border-dashed border-primary bg-primary/10 backdrop-blur-[1px]">
          <div className="flex flex-col items-center gap-2 text-primary">
            <Upload className="size-8" />
            <p className="text-sm font-semibold">{w.dropHere}</p>
          </div>
        </div>
      )}

      <Dialog open={confirm != null} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogContent closeLabel={t.common.close}>
          <DialogTitle className="text-lg font-semibold">{confirm === "discard" ? w.discardTitle : w.noSubjectTitle}</DialogTitle>
          <DialogDescription className="mt-1.5 text-sm text-muted-foreground">{confirm === "discard" ? w.discardText : w.noSubjectText}</DialogDescription>
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={() => setConfirm(null)} className="h-9 rounded-lg px-4 text-sm hover:bg-accent">
              {t.common.cancel}
            </button>
            {confirm === "discard" ? (
              <button type="button" onClick={discard} className="h-9 rounded-lg bg-destructive px-4 text-sm font-medium text-white hover:brightness-110" data-testid="webmail-discard-confirm">
                {w.discard}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setConfirm(null);
                  trySend(true);
                }}
                className="h-9 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:brightness-110"
                data-testid="webmail-send-anyway"
              >
                {w.sendAnyway}
              </button>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function HeadBtn({ label, onClick, children, className, testId }: { label: string; onClick: () => void; children: React.ReactNode; className?: string; testId?: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} data-testid={testId} className={cn("grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground md:size-8 [&_svg]:size-4", className)}>
      {children}
    </button>
  );
}

function FileChip({ name, size, progress, error, onRemove }: { name: string; size: number; progress: number; error?: string | null; onRemove: () => void }) {
  const t = useT().webmail.compose;
  const done = progress >= 1;
  return (
    <li className={cn("relative flex h-9 max-w-60 items-center gap-2 overflow-hidden rounded-lg border pl-2.5 pr-1 text-[13px]", error ? "border-destructive/40 bg-destructive/8 text-destructive" : "border-border bg-muted/50")} title={error ?? name} data-testid="webmail-upload">
      {!done && !error && <span aria-hidden className="absolute inset-y-0 left-0 bg-primary/12 transition-[width] duration-200" style={{ width: `${Math.round(progress * 100)}%` }} />}
      <Paperclip aria-hidden className="relative size-3.5 shrink-0 text-muted-foreground" />
      <span className="relative min-w-0 truncate font-medium">{name}</span>
      <span className="relative shrink-0 text-xs text-muted-foreground tabular-nums">{done || error ? formatSize(size) : `${Math.round(progress * 100)}%`}</span>
      <button type="button" onClick={onRemove} aria-label={t.removeAttachment(name)} className="relative grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground">
        <X className="size-3.5" />
      </button>
      {!done && !error && <span role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)} className="sr-only" />}
    </li>
  );
}
