"use client";
/**
 * Opstelvensters: openen (nieuw, antwoorden, allen, doorsturen, concept), versturen met 10 s "ongedaan maken"
 * (pas daarna roept de client compose.send aan), en de lijst van open vensters.
 */
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { errorInfo } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { forwardBlock, htmlToText, pickIdentity, quoteFor, referencesFor, replyRecipients, type Recipient } from "./compose-utils";
import { forwardSubject, replySubject } from "./lib/mail-utils";
import { useToast } from "./toasts";
import { wm } from "./trpc";
import type { WebmailIdentity, WebmailMessage, WebmailMessagePage, WebmailMessageSummary } from "./types";

export const UNDO_SECONDS = 10;

export interface UploadItem {
  key: string;
  filename: string;
  size: number;
  contentType: string;
  /** 0–1 */
  progress: number;
  uploadId: string | null;
  error: string | null;
}

export interface ForwardItem {
  key: string;
  folder: string;
  uid: number;
  part: string;
  filename: string;
  size: number;
  contentType: string;
}

export interface ComposeState {
  id: string;
  kind: "new" | "reply" | "replyAll" | "forward" | "draft";
  from: string;
  to: Recipient[];
  cc: Recipient[];
  bcc: Recipient[];
  showCc: boolean;
  showBcc: boolean;
  subject: string;
  /** Inhoud van de editor (zonder handtekening en citaat). */
  html: string;
  /** Citaat of doorgestuurd bericht, onder de handtekening. */
  quoteHtml: string;
  /** Handtekening zoals in dit venster bewerkt ("" = geen); alleen geldig als signatureEdited. */
  signatureHtml?: string;
  /** De gebruiker heeft de handtekening in dit venster aangepast: niet meer meewisselen met de afzender. */
  signatureEdited?: boolean;
  uploads: UploadItem[];
  forwards: ForwardItem[];
  inReplyTo: string | null;
  references: string[];
  replyTo: { folder: string; uid: number; kind: "reply" | "forward" } | null;
  draftUid: number | null;
  minimized: boolean;
  maximized: boolean;
  /** Teller voor de editor: bij een wijziging van buitenaf (bv. ongedaan maken) opnieuw laden. */
  rev: number;
}

export interface Prefill {
  to?: Recipient[];
  cc?: Recipient[];
  subject?: string;
  html?: string;
}

interface ComposerCtx {
  windows: ComposeState[];
  openNew: (p?: Prefill) => void;
  openReply: (kind: "reply" | "replyAll" | "forward", m: WebmailMessageSummary | WebmailMessage) => Promise<void>;
  openDraft: (m: WebmailMessage) => void;
  update: (id: string, patch: Partial<ComposeState> | ((s: ComposeState) => Partial<ComposeState>)) => void;
  close: (id: string) => void;
  focusWindow: (id: string) => void;
  /** Versturen met aftelling; venster gaat dicht en komt terug bij ongedaan maken of een fout. */
  send: (s: ComposeState) => void;
  identities: WebmailIdentity[];
  signatureFor: (address: string) => string | null;
  ownAddresses: Set<string>;
  /** Bekende adressen (uit geladen berichten) voor suggesties. */
  knownAddresses: () => Recipient[];
}

const Ctx = createContext<ComposerCtx | null>(null);
export function useComposer(): ComposerCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useComposer buiten ComposerProvider");
  return c;
}

let seq = 0;
const newId = () => `c${Date.now().toString(36)}${++seq}`;

/** Volledige HTML zoals hij verstuurd wordt. */
export function finalHtml(s: ComposeState, signature: string | null): string {
  const sig = signature ? `<br><div class="signature">-- <br>${signature}</div>` : "";
  const quote = s.quoteHtml ? `<br>${s.quoteHtml}` : "";
  return `${s.html}${sig}${quote}`;
}

export function ComposerProvider({ children, folder }: { children: ReactNode; folder: string }) {
  const t = useT().webmail;
  const toast = useToast();
  const utils = wm.useUtils();
  const qc = useQueryClient();
  const idsQ = wm.identities.list.useQuery(undefined, { staleTime: 10 * 60_000 });
  const settingsQ = wm.settings.get.useQuery(undefined, { staleTime: 5 * 60_000 });
  const identities = useMemo(() => idsQ.data ?? [], [idsQ.data]);
  const ownAddresses = useMemo(() => new Set(identities.map((i) => i.address.toLowerCase())), [identities]);
  const [windows, setWindows] = useState<ComposeState[]>([]);
  const pending = useRef(new Map<string, ComposeState>());
  const sendM = wm.compose.send.useMutation();

  const signatureFor = useCallback(
    (address: string) => {
      const s = settingsQ.data?.signatures[address] ?? identities.find((i) => i.address === address)?.signatureHtml ?? null;
      return s && s.replace(/<[^>]+>/g, "").trim() ? s : s && /<img/i.test(s) ? s : null;
    },
    [settingsQ.data, identities],
  );

  const blank = useCallback(
    (kind: ComposeState["kind"], from?: string): ComposeState => ({
      id: newId(),
      kind,
      from: from ?? pickIdentity(identities, null),
      to: [],
      cc: [],
      bcc: [],
      showCc: false,
      showBcc: false,
      subject: "",
      html: "",
      quoteHtml: "",
      uploads: [],
      forwards: [],
      inReplyTo: null,
      references: [],
      replyTo: null,
      draftUid: null,
      minimized: false,
      maximized: false,
      rev: 0,
    }),
    [identities],
  );

  const push = (s: ComposeState) =>
    setWindows((w) => {
      // Max. drie open; oudere worden geminimaliseerd.
      const rest = w.map((x) => ({ ...x, minimized: true }));
      return [...rest, s].slice(-4);
    });

  const openNew = useCallback(
    (p?: Prefill) => {
      const s = blank("new");
      push({ ...s, to: p?.to ?? [], cc: p?.cc ?? [], showCc: !!p?.cc?.length, subject: p?.subject ?? "", html: p?.html ? `<p>${p.html}</p>` : "" });
    },
    [blank],
  );

  const openReply = useCallback(
    async (kind: "reply" | "replyAll" | "forward", src: WebmailMessageSummary | WebmailMessage) => {
      const m: WebmailMessage = "attachments" in src ? src : await utils.messages.get.fetch({ folder: src.folder, uid: src.uid, markSeen: false });
      const s = blank(kind, pickIdentity(identities, m));
      if (kind === "forward") {
        push({
          ...s,
          subject: forwardSubject(m.subject),
          quoteHtml: forwardBlock(m, { header: t.compose.forwardedHeader, from: t.compose.fromLabel, date: t.compose.dateLabel, subject: t.compose.subjectLabel, to: t.compose.toLabel }),
          forwards: m.attachments
            .filter((a) => !a.contentId || !(m.html ?? "").includes(`cid:${a.contentId.replace(/^<|>$/g, "")}`))
            .map((a) => ({ key: `${m.uid}:${a.part}`, folder: m.folder, uid: m.uid, part: a.part, filename: a.filename, size: a.size, contentType: a.contentType })),
          replyTo: { folder: m.folder, uid: m.uid, kind: "forward" },
        });
        return;
      }
      const { to, cc } = replyRecipients(m, ownAddresses, kind === "replyAll");
      push({
        ...s,
        to,
        cc,
        showCc: cc.length > 0,
        subject: replySubject(m.subject),
        quoteHtml: quoteFor(m, t.compose.wrote),
        inReplyTo: m.messageId,
        references: referencesFor(m),
        replyTo: { folder: m.folder, uid: m.uid, kind: "reply" },
      });
    },
    [blank, identities, ownAddresses, t, utils],
  );

  const openDraft = useCallback(
    (m: WebmailMessage) => {
      const s = blank("draft", pickIdentity(identities, null));
      const fromAddr = m.from?.address && ownAddresses.has(m.from.address.toLowerCase()) ? m.from.address : s.from;
      push({
        ...s,
        from: fromAddr,
        to: m.to.map((p) => ({ name: p.name, address: p.address })),
        cc: m.cc.map((p) => ({ name: p.name, address: p.address })),
        showCc: m.cc.length > 0,
        subject: m.subject,
        html: m.html ?? (m.text ? `<p>${m.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>` : ""),
        inReplyTo: m.inReplyTo,
        references: m.references,
        draftUid: m.uid,
        forwards: m.attachments.map((a) => ({ key: `${m.uid}:${a.part}`, folder: m.folder, uid: m.uid, part: a.part, filename: a.filename, size: a.size, contentType: a.contentType })),
      });
    },
    [blank, identities, ownAddresses],
  );

  const update = useCallback((id: string, patch: Partial<ComposeState> | ((s: ComposeState) => Partial<ComposeState>)) => {
    setWindows((w) => w.map((s) => (s.id === id ? { ...s, ...(typeof patch === "function" ? patch(s) : patch) } : s)));
  }, []);
  const close = useCallback((id: string) => setWindows((w) => w.filter((s) => s.id !== id)), []);
  const focusWindow = useCallback((id: string) => setWindows((w) => w.map((s) => (s.id === id ? { ...s, minimized: false } : s))), []);

  const reallySend = useCallback(
    async (s: ComposeState) => {
      const sig = s.signatureEdited ? s.signatureHtml || null : signatureFor(s.from);
      const html = finalHtml(s, sig);
      try {
        await sendM.mutateAsync({
          from: s.from,
          to: s.to,
          cc: s.cc,
          bcc: s.bcc,
          subject: s.subject,
          html,
          text: htmlToText(html),
          inReplyTo: s.inReplyTo,
          references: s.references,
          attachmentIds: s.uploads.filter((u) => u.uploadId).map((u) => u.uploadId!),
          forwardAttachments: s.forwards.map((f) => ({ folder: f.folder, uid: f.uid, part: f.part })),
          draftUid: s.draftUid,
          replyTo: s.replyTo,
        });
        pending.current.delete(s.id);
        toast.show({ text: t.compose.sent, tone: "success", testId: "webmail-toast-sent" });
        void utils.folders.list.invalidate();
        void utils.messages.list.invalidate();
      } catch (e) {
        pending.current.delete(s.id);
        const i = errorInfo(e);
        toast.show({ text: i.message === "FROM_NOT_ALLOWED" ? t.compose.fromNotAllowed : i.message === "ATTACHMENTS_TOO_LARGE" ? t.compose.tooLarge : `${t.compose.sendFailed}${i.message && !/^[A-Z_]+$/.test(i.message) ? `: ${i.message}` : ""}`, tone: "error", duration: 8000 });
        setWindows((w) => [...w, { ...s, minimized: false, rev: s.rev + 1 }]);
      }
    },
    [sendM, signatureFor, t, toast, utils],
  );

  const send = useCallback(
    (s: ComposeState) => {
      setWindows((w) => w.filter((x) => x.id !== s.id));
      pending.current.set(s.id, s);
      let done = false;
      const fire = () => {
        if (done) return;
        done = true;
        void reallySend(s);
      };
      toast.show({
        id: `send-${s.id}`,
        text: (left) => t.compose.sendingIn(left),
        duration: UNDO_SECONDS * 1000,
        countdown: true,
        testId: "webmail-toast-undo",
        onExpire: fire,
        onDismiss: fire,
        action: {
          label: t.actions.undo,
          testId: "webmail-undo-send",
          onClick: () => {
            if (done) return;
            done = true;
            pending.current.delete(s.id);
            setWindows((w) => [...w, { ...s, minimized: false, rev: s.rev + 1 }]);
            toast.show({ text: t.compose.undone });
          },
        },
      });
    },
    [reallySend, t, toast],
  );

  // Niet weggaan terwijl er nog iets wacht om verstuurd te worden.
  useEffect(() => {
    const on = (e: BeforeUnloadEvent) => {
      if (pending.current.size > 0 || windows.some((w) => w.uploads.some((u) => u.progress < 1 && !u.error))) {
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", on);
    return () => window.removeEventListener("beforeunload", on);
  }, [windows]);

  const knownAddresses = useCallback(() => {
    const map = new Map<string, Recipient>();
    for (const q of qc.getQueryCache().findAll()) {
      const k = q.queryKey as unknown[];
      if (!Array.isArray(k[0]) || (k[0] as string[]).join(".") !== "messages.list") continue;
      const d = q.state.data as { pages?: WebmailMessagePage[] } | undefined;
      for (const p of d?.pages ?? [])
        for (const m of p.items)
          for (const a of [m.from, ...m.to, ...m.cc]) {
            if (!a) continue;
            const addr = a.address.toLowerCase();
            if (ownAddresses.has(addr)) continue;
            const prev = map.get(addr);
            if (!prev || (!prev.name && a.name)) map.set(addr, { name: a.name, address: addr });
          }
    }
    return [...map.values()];
  }, [qc, ownAddresses]);

  void folder;
  const value: ComposerCtx = { windows, openNew, openReply, openDraft, update, close, focusWindow, send, identities, signatureFor, ownAddresses, knownAddresses };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
