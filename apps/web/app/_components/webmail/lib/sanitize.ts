/**
 * HTML-mail veilig maken voor een sandbox-iframe (srcdoc).
 *
 * - DOMPurify haalt scripts, event-handlers, formulieren, iframes en `javascript:`-links weg.
 * - Externe afbeeldingen (img src/srcset, background-attribuut, url() in style) worden standaard geblokkeerd;
 *   met `allowRemote` gaan ze via de afbeeldingsproxy (`proxy(url)`), nooit rechtstreeks.
 * - `cid:`-verwijzingen worden de URL van de bijbehorende bijlage (`cid(contentId)`).
 * - Links openen in een nieuw tabblad zonder referrer; links waarvan de zichtbare tekst een ander domein
 *   noemt dan het echte doel tellen als misleidend.
 * - Het document krijgt een strikte CSP-meta: geen scripts, geen verbindingen, afbeeldingen alleen data:/blob:
 *   en de eigen oorsprong (de proxy en bijlagen).
 */
import DOMPurify from "dompurify";

export interface SanitizeOptions {
  /** Externe afbeeldingen laden (via de proxy). */
  allowRemote: boolean;
  /** Maakt van een externe URL de proxy-URL (absolute URL op de eigen oorsprong). */
  proxy: (url: string) => string;
  /** URL van een inline bijlage op content-id (zonder `<>`), of null als die er niet is. */
  cid: (contentId: string) => string | null;
  /** Eigen oorsprong voor de CSP (bv. https://mail.panel.test). */
  origin: string;
  /** Donkere leesweergave: alleen voor mail zonder eigen kleuren. */
  dark?: boolean;
}

export interface DeceptiveLink {
  text: string;
  href: string;
  shownHost: string;
  realHost: string;
}

export interface SanitizeResult {
  srcdoc: string;
  /** Aantal geblokkeerde externe bronnen (0 = geen balk tonen). */
  blocked: number;
  deceptive: DeceptiveLink[];
  /** De mail zet zelf kleuren/achtergronden (dan niet aan het thema aanpassen). */
  styled: boolean;
}

const BLANK = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
const REMOTE = /^(https?:)?\/\//i;
const URL_IN_CSS = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;

function hostOf(u: string): string | null {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** Domein dat de linktekst noemt ("www.bank.nl", "https://bank.nl/login"), of null als de tekst geen URL is. */
export function shownHost(text: string): string | null {
  const t = text.trim();
  if (!t || /\s/.test(t) || t.length > 200) return null;
  const m = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#].*)?$/i.exec(t);
  return m ? m[1]!.toLowerCase().replace(/^www\./, "") : null;
}

/** Hetzelfde domein of een subdomein ervan (links.bank.nl telt als bank.nl). */
function sameSite(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function cspFor(origin: string): string {
  return [
    "default-src 'none'",
    `img-src data: blob: ${origin}`,
    "style-src 'unsafe-inline'",
    "font-src data:",
    "media-src 'none'",
    "script-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
  ].join("; ");
}

const BASE_CSS = (dark: boolean) => `
html,body{margin:0;padding:0}
body{font:14px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;word-wrap:break-word;overflow-wrap:anywhere;padding:2px 2px 8px;${dark ? "color:#e7e6ef;background:transparent;" : "color:#1d1b2a;background:transparent;"}}
img{max-width:100%;height:auto}
table{max-width:100%}
pre{white-space:pre-wrap}
a{color:${dark ? "#a99bff" : "#5b3fd6"}}
blockquote{margin:0 0 0 .8ex;border-left:2px solid ${dark ? "#4a4760" : "#d4d1e2"};padding-left:1ex;color:${dark ? "#b3b0c6" : "#5c5a6e"}}
img[data-blocked]{display:inline-block;min-width:24px;min-height:24px;background:${dark ? "#2a2838" : "#eeedf4"};border-radius:4px;outline:1px dashed ${dark ? "#4a4760" : "#cfcce0"}}
`;

let hooked = false;
// Toestand voor de hooks van één sanitize-aanroep (DOMPurify is synchroon).
let state: { opts: SanitizeOptions; blocked: number; deceptive: DeceptiveLink[]; styled: boolean } | null = null;

function rewriteCssUrls(css: string): string {
  const s = state!;
  return css.replace(URL_IN_CSS, (_all, _q, url: string) => {
    if (/^cid:/i.test(url)) {
      const u = s.opts.cid(url.slice(4).replace(/^<|>$/g, ""));
      return u ? `url("${u}")` : "none";
    }
    if (/^data:image\//i.test(url)) return `url("${url}")`;
    if (REMOTE.test(url)) {
      if (!s.opts.allowRemote) {
        s.blocked++;
        return "none";
      }
      return `url("${s.opts.proxy(url.startsWith("//") ? `https:${url}` : url)}")`;
    }
    return "none";
  });
}

function rewriteSrc(el: Element, attr: string) {
  const s = state!;
  const v = el.getAttribute(attr);
  if (v == null) return;
  const src = v.trim();
  if (/^cid:/i.test(src)) {
    const u = s.opts.cid(src.slice(4).replace(/^<|>$/g, ""));
    if (u) el.setAttribute(attr, u);
    else el.removeAttribute(attr);
    return;
  }
  if (/^data:image\//i.test(src)) return;
  if (REMOTE.test(src)) {
    if (!s.opts.allowRemote) {
      s.blocked++;
      // Transparante pixel i.p.v. een "kapotte afbeelding"; de CSS tekent een rustige plaatshouder.
      el.setAttribute(attr, BLANK);
      el.setAttribute("data-blocked", "");
      if (el.getAttribute("alt")) el.setAttribute("title", el.getAttribute("alt")!);
      el.setAttribute("alt", "");
      return;
    }
    el.setAttribute(attr, s.opts.proxy(src.startsWith("//") ? `https:${src}` : src));
    return;
  }
  el.removeAttribute(attr);
}

function installHooks() {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook("uponSanitizeElement", (node, data) => {
    if (!state) return;
    if (data.tagName === "style" && node.textContent) node.textContent = rewriteCssUrls(node.textContent);
  });
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (!state) return;
    const el = node as Element;
    if (!el.tagName) return;
    const tag = el.tagName.toLowerCase();
    if (el.hasAttribute("style")) {
      const st = el.getAttribute("style")!;
      if (/(background|color)\s*:/i.test(st)) state.styled = true;
      el.setAttribute("style", rewriteCssUrls(st));
    }
    if (el.hasAttribute("bgcolor")) state.styled = true;
    if (tag === "img") {
      rewriteSrc(el, "src");
      if (el.hasAttribute("srcset")) {
        // srcset met externe bronnen: weg (de src blijft over); proxying per kandidaat is het niet waard.
        if (REMOTE.test(el.getAttribute("srcset")!.trim()) && !state.opts.allowRemote) state.blocked++;
        el.removeAttribute("srcset");
      }
    }
    if (el.hasAttribute("background")) {
      const bg = el.getAttribute("background")!;
      el.removeAttribute("background");
      if (REMOTE.test(bg)) {
        if (!state.opts.allowRemote) state.blocked++;
        else el.setAttribute("background", state.opts.proxy(bg));
      }
    }
    if (tag === "a") {
      const href = el.getAttribute("href");
      if (href && /^(https?:|mailto:)/i.test(href.trim())) {
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer nofollow");
        const real = hostOf(href.trim());
        const shown = shownHost(el.textContent ?? "");
        if (real && shown && !sameSite(real, shown)) {
          state.deceptive.push({ text: (el.textContent ?? "").trim(), href: href.trim(), shownHost: shown, realHost: real });
          el.setAttribute("data-deceptive", "");
          el.setAttribute("title", href.trim());
        }
      } else if (href && !href.startsWith("#")) {
        el.removeAttribute("href");
      }
    }
  });
}

const PURIFY_CONFIG = {
  WHOLE_DOCUMENT: false,
  FORBID_TAGS: ["script", "iframe", "frame", "frameset", "object", "embed", "form", "input", "button", "textarea", "select", "base", "meta", "link", "video", "audio", "source", "svg", "math"],
  FORBID_ATTR: ["srcdoc", "formaction", "action", "ping", "autofocus"],
  ADD_ATTR: ["target", "background", "bgcolor", "cellpadding", "cellspacing", "align", "valign"],
  ALLOW_DATA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  FORCE_BODY: true,
};

/** Maakt een veilige srcdoc van ruwe mail-HTML. */
export function sanitizeMail(html: string, opts: SanitizeOptions): SanitizeResult {
  installHooks();
  state = { opts, blocked: 0, deceptive: [], styled: false };
  try {
    const clean = DOMPurify.sanitize(html, PURIFY_CONFIG) as unknown as string;
    const { blocked, deceptive, styled } = state;
    const dark = !!opts.dark && !styled;
    const srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${cspFor(opts.origin)}"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="${dark ? "dark" : "light"}"><base target="_blank"><style>:root{color-scheme:${dark ? "dark" : "light"}}${BASE_CSS(dark)}</style></head><body>${clean}</body></html>`;
    return { srcdoc, blocked, deceptive, styled };
  } finally {
    state = null;
  }
}

/** Platte tekst → eenvoudige HTML (links klikbaar, citaten als blockquote). */
export function textToHtml(text: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const linkify = (s: string) => esc(s).replace(/\bhttps?:\/\/[^\s<>"]+[^\s<>".,;:!?)]/g, (u) => `<a href="${u}">${u}</a>`);
  const out: string[] = [];
  let depth = 0;
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^((?:>\s?)*)(.*)$/.exec(raw)!;
    const d = (m[1]!.match(/>/g) ?? []).length;
    while (depth < d) (out.push("<blockquote>"), depth++);
    while (depth > d) (out.push("</blockquote>"), depth--);
    out.push(`${linkify(m[2]!)}<br>`);
  }
  while (depth-- > 0) out.push("</blockquote>");
  return `<div style="white-space:pre-wrap;font-family:inherit">${out.join("")}</div>`;
}
