/** Hulpfuncties voor opstellen: antwoord-ontvangers, citaat, html → tekst, Word-plakwerk opschonen. */
import DOMPurify from "dompurify";
import { baseSubject, displayName, fullTime } from "./lib/mail-utils";
import type { WebmailAddressOut, WebmailIdentity, WebmailMessage } from "./types";

export interface Recipient {
  name: string | null;
  address: string;
}

const lc = (s: string) => s.trim().toLowerCase();

function uniq(list: Recipient[], exclude: Set<string>): Recipient[] {
  const seen = new Set<string>();
  const out: Recipient[] = [];
  for (const r of list) {
    const a = lc(r.address);
    if (!a || seen.has(a) || exclude.has(a)) continue;
    seen.add(a);
    out.push({ name: r.name ?? null, address: a });
  }
  return out;
}

/** Ontvangers voor antwoorden / allen antwoorden. */
export function replyRecipients(m: Pick<WebmailMessage, "from" | "to" | "cc" | "replyTo">, own: Set<string>, all: boolean): { to: Recipient[]; cc: Recipient[] } {
  const fromMe = !!m.from && own.has(lc(m.from.address));
  // Eigen verzonden bericht: antwoord gaat naar de oorspronkelijke ontvangers.
  const primary: WebmailAddressOut[] = fromMe ? m.to : m.replyTo.length ? m.replyTo : m.from ? [m.from] : [];
  const to = uniq(primary, fromMe ? new Set() : own);
  if (!all) return { to: to.length ? to : uniq(m.to, own), cc: [] };
  const toSet = new Set(to.map((r) => r.address));
  const cc = uniq([...(fromMe ? [] : m.to), ...m.cc], new Set([...own, ...toSet]));
  return { to, cc };
}

/** Afzender kiezen: de identiteit waar het origineel naartoe ging, anders de standaard. */
export function pickIdentity(ids: WebmailIdentity[], m?: Pick<WebmailMessage, "to" | "cc"> | null): string {
  if (m) {
    const targets = new Set([...m.to, ...m.cc].map((p) => lc(p.address)));
    const hit = ids.find((i) => targets.has(lc(i.address)));
    if (hit) return hit.address;
  }
  return (ids.find((i) => i.isDefault) ?? ids.find((i) => i.primary) ?? ids[0])?.address ?? "";
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Origineel als veilige HTML (zonder scripts; afbeeldingen blijven verwijzingen). */
export function originalHtml(m: Pick<WebmailMessage, "html" | "text">): string {
  if (m.html) return DOMPurify.sanitize(m.html, { FORBID_TAGS: ["style", "script", "iframe", "form", "input", "button"], FORBID_ATTR: ["id"] }) as unknown as string;
  return `<div style="white-space:pre-wrap">${esc(m.text ?? "")}</div>`;
}

const who = (p: WebmailAddressOut | null) => (p ? (p.name ? `${esc(p.name)} &lt;${esc(p.address)}&gt;` : esc(p.address)) : "");

export function quoteFor(m: WebmailMessage, wrote: (date: string, who: string) => string): string {
  return `<p>${esc(wrote(fullTime(new Date(m.date)), m.from ? displayName(m.from) : ""))}</p><blockquote type="cite" style="margin:0 0 0 .8ex;border-left:2px solid #ccc;padding-left:1ex">${originalHtml(m)}</blockquote>`;
}

export function forwardBlock(m: WebmailMessage, labels: { header: string; from: string; date: string; subject: string; to: string }): string {
  const rows = [
    [labels.from, who(m.from)],
    [labels.date, esc(fullTime(new Date(m.date)))],
    [labels.subject, esc(m.subject)],
    [labels.to, m.to.map(who).join(", ")],
  ];
  return `<p>${esc(labels.header)}<br>${rows.map(([k, v]) => `${esc(k!)}: ${v}`).join("<br>")}</p>${originalHtml(m)}`;
}

/** Referenties voor een antwoord: References van het origineel + zijn Message-ID (max. 100, laatste blijven). */
export function referencesFor(m: Pick<WebmailMessage, "references" | "messageId">): string[] {
  const refs = [...m.references];
  if (m.messageId && !refs.includes(m.messageId)) refs.push(m.messageId);
  return refs.slice(-100);
}

export { baseSubject };

/** HTML → platte tekst (voor multipart/alternative). */
export function htmlToText(html: string): string {
  if (typeof document === "undefined") return html.replace(/<[^>]+>/g, "");
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const walk = (n: Node, quote: number): string => {
    if (n.nodeType === 3) return (n.textContent ?? "").replace(/\s+/g, " ");
    if (n.nodeType !== 1) return "";
    const el = n as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === "br") return "\n";
    if (tag === "style" || tag === "script" || tag === "head") return "";
    if (tag === "img") return el.getAttribute("alt") ? `[${el.getAttribute("alt")}]` : "";
    const q = tag === "blockquote" ? quote + 1 : quote;
    let inner = [...el.childNodes].map((c) => walk(c, q)).join("");
    if (tag === "a") {
      const href = el.getAttribute("href");
      if (href && /^https?:/i.test(href) && href !== inner.trim()) inner = `${inner} <${href}>`;
    }
    if (tag === "li") return `\n• ${inner.trim()}`;
    if (tag === "blockquote") return `\n${inner.trim().split("\n").map((l) => `> ${l}`).join("\n")}\n`;
    if (/^(p|div|h[1-6]|ul|ol|pre|table|tr)$/.test(tag)) return `\n${inner.trim()}\n`;
    return inner;
  };
  return walk(doc.body, 0)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Word/Outlook-plakwerk opschonen vóór TipTap het parseert. */
export function cleanPastedHtml(html: string): string {
  return html
    .replace(/<!--\[if[\s\S]*?<!\[endif\]-->/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?o:[^>]*>/gi, "")
    .replace(/<\/?(w|m|v):[^>]*>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<meta[^>]*>/gi, "")
    .replace(/\sclass="?Mso[^"\s>]*"?/gi, "")
    .replace(/mso-[^:;"]+:[^;"]+;?/gi, "");
}

/** Is het bericht leeg (geen tekst en geen afbeeldingen)? */
export function isEmptyHtml(html: string): boolean {
  return !/<img\b/i.test(html) && html.replace(/<[^>]+>/g, "").replace(/&nbsp;|\s/g, "") === "";
}
