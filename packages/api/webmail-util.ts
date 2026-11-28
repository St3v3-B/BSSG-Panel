/**
 * Pure hulpfuncties van de webmail, gedeeld door de server en de mock: gesprekken, mappen sorteren,
 * Authentication-Results en List-Unsubscribe lezen.
 */
import type { WebmailAddressOut, WebmailAuthResult, WebmailFolder, WebmailFolderRole, WebmailMessageSummary, WebmailThread } from "./webmail-schemas";

/** Onderwerp zonder Re:/Fwd:/Aw:/Antw:/Fw:/Doorst:-voorvoegsels (ook gestapeld en met [n]). */
export function baseSubject(subject: string): string {
  let s = subject.trim();
  for (;;) {
    const n = s.replace(/^(re|fwd?|aw|antw|wg|doorst|tr|sv)(\[\d+\])?\s*:\s*/i, "").replace(/^\[[^\]]{1,40}\]\s*/, (m) => (/^\[(re|fwd?)\]/i.test(m) ? "" : m));
    if (n === s) break;
    s = n;
  }
  return s.toLowerCase().replace(/\s+/g, " ");
}

/** cyrb53 (53-bit, geen node:crypto zodat dit ook in de browser werkt). */
function hashId(v: string): string {
  let h1 = 0xdeadbeef ^ 0, h2 = 0x41c6ce57 ^ 0;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Gesprek-id: eerste References-id, anders In-Reply-To, anders eigen Message-ID, anders het basisonderwerp. */
export function threadIdOf(m: Pick<WebmailMessageSummary, "references" | "inReplyTo" | "messageId" | "subject">): string {
  const root = m.references.find((r) => r.trim()) ?? m.inReplyTo ?? m.messageId;
  return root ? `m-${hashId(root.trim().toLowerCase())}` : `s-${hashId(baseSubject(m.subject))}`;
}

/** Groepeert de berichten van één pagina (items al nieuwste eerst). */
export function groupThreads(items: WebmailMessageSummary[]): WebmailThread[] {
  const map = new Map<string, WebmailMessageSummary[]>();
  for (const m of items) {
    const l = map.get(m.threadId);
    if (l) l.push(m);
    else map.set(m.threadId, [m]);
  }
  const out: WebmailThread[] = [];
  for (const [threadId, list] of map) {
    list.sort((a, b) => b.date.getTime() - a.date.getTime());
    const participants: WebmailAddressOut[] = [];
    for (const m of [...list].reverse()) if (m.from && !participants.some((p) => p.address === m.from!.address)) participants.push(m.from);
    out.push({
      threadId,
      uids: list.map((m) => m.uid),
      count: list.length,
      subject: list[list.length - 1]!.subject,
      participants,
      latestDate: list[0]!.date,
      unseen: list.filter((m) => !m.seen).length,
      flagged: list.some((m) => m.flagged),
      hasAttachments: list.some((m) => m.hasAttachments),
    });
  }
  return out.sort((a, b) => b.latestDate.getTime() - a.latestDate.getTime());
}

const SPECIAL: Record<string, WebmailFolderRole> = {
  "\\drafts": "drafts",
  "\\sent": "sent",
  "\\junk": "junk",
  "\\trash": "trash",
  "\\archive": "archive",
  "\\flagged": "flagged",
  "\\all": "all",
};

export function folderRole(name: string, specialUse: string | null | undefined): WebmailFolderRole | null {
  if (name.toUpperCase() === "INBOX") return "inbox";
  return specialUse ? (SPECIAL[specialUse.toLowerCase()] ?? null) : null;
}

const ROLE_ORDER: WebmailFolderRole[] = ["inbox", "drafts", "sent", "archive", "junk", "trash", "flagged", "all"];

/** INBOX, dan speciale mappen, dan de rest alfabetisch (submappen direct onder hun ouder). */
export function sortFolders(folders: WebmailFolder[]): WebmailFolder[] {
  const rank = (f: WebmailFolder) => (f.role ? ROLE_ORDER.indexOf(f.role) : ROLE_ORDER.length);
  return [...folders].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, "nl", { sensitivity: "base" }));
}

export function folderView(name: string, delimiter: string | null, specialUse: string | null | undefined, unseen: number, total: number): WebmailFolder {
  const i = delimiter ? name.lastIndexOf(delimiter) : -1;
  return {
    name,
    displayName: i >= 0 ? name.slice(i + delimiter!.length) : name,
    parent: i > 0 ? name.slice(0, i) : null,
    delimiter,
    role: folderRole(name, specialUse),
    unseen,
    total,
  };
}

const AUTH_VALUES = new Set<WebmailAuthResult>(["pass", "fail", "softfail", "neutral", "none", "temperror", "permerror"]);

/**
 * Authentication-Results (RFC 8601): `spf=pass …; dkim=fail …; dmarc=pass …`. Bij meerdere resultaten van één
 * methode telt de slechtste (fail boven pass). Onbekende waarden (bv. `policy`) worden genegeerd.
 */
export function parseAuthResults(raw: string | null | undefined): { spf: WebmailAuthResult | null; dkim: WebmailAuthResult | null; dmarc: WebmailAuthResult | null; raw: string } | null {
  if (!raw || !raw.trim()) return null;
  const order: WebmailAuthResult[] = ["fail", "permerror", "softfail", "temperror", "neutral", "none", "pass"];
  const pick = (method: string): WebmailAuthResult | null => {
    const found = [...raw.matchAll(new RegExp(`(?:^|[;\\s])${method}\\s*=\\s*([a-z]+)`, "gi"))].map((m) => m[1]!.toLowerCase() as WebmailAuthResult).filter((v) => AUTH_VALUES.has(v));
    if (!found.length) return null;
    return order.find((o) => found.includes(o)) ?? null;
  };
  return { spf: pick("spf"), dkim: pick("dkim"), dmarc: pick("dmarc"), raw: raw.slice(0, 2000) };
}

/** List-Unsubscribe: `<https://…>, <mailto:…>`; oneClick als List-Unsubscribe-Post `List-Unsubscribe=One-Click` meekomt. */
export function parseListUnsubscribe(raw: string | null | undefined, post?: string | null): { http: string | null; mailto: string | null; oneClick: boolean } | null {
  if (!raw) return null;
  const urls = [...raw.matchAll(/<([^>]+)>/g)].map((m) => m[1]!.trim());
  const http = urls.find((u) => /^https:\/\//i.test(u)) ?? urls.find((u) => /^http:\/\//i.test(u)) ?? null;
  const mailto = urls.find((u) => /^mailto:/i.test(u)) ?? null;
  if (!http && !mailto) return null;
  return { http, mailto, oneClick: !!http && /list-unsubscribe\s*=\s*one-click/i.test(post ?? "") };
}

/** Staat de afzender (adres of domein) op de allowlist voor externe afbeeldingen? */
export function senderAllowed(from: string | null | undefined, allowlist: string[]): boolean {
  if (!from) return false;
  const a = from.toLowerCase();
  const domain = a.split("@")[1] ?? "";
  return allowlist.some((e) => e === a || (!e.includes("@") && (domain === e || domain.endsWith(`.${e}`))));
}
