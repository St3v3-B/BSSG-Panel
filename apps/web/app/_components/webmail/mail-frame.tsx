"use client";
/**
 * Toont opgeschoonde mail-HTML in een sandbox-iframe (srcdoc) met automatische hoogte.
 *
 * sandbox: allow-popups (+ escape) zodat links in een normaal tabblad openen; allow-same-origin alleen zodat
 * deze pagina de hoogte kan meten. Scripts kunnen er niet draaien: geen allow-scripts, CSP script-src 'none',
 * en DOMPurify heeft ze al verwijderd.
 */
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export function MailFrame({ srcdoc, title, className, onLinkHover }: { srcdoc: string; title: string; className?: string; onLinkHover?: (href: string | null) => void }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(120);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let ro: ResizeObserver | null = null;
    let raf = 0;
    const measure = () => {
      const doc = el.contentDocument;
      if (!doc?.documentElement) return;
      const h = Math.max(doc.documentElement.scrollHeight, doc.body?.scrollHeight ?? 0);
      if (h > 0) setHeight(Math.min(h + 2, 40_000));
    };
    const onLoad = () => {
      measure();
      const doc = el.contentDocument;
      if (!doc) return;
      try {
        ro = new ResizeObserver(() => {
          cancelAnimationFrame(raf);
          raf = requestAnimationFrame(measure);
        });
        if (doc.body) ro.observe(doc.body);
      } catch {
        /* geen ResizeObserver */
      }
      // Afbeeldingen die later laden veranderen de hoogte.
      doc.querySelectorAll("img").forEach((img) => img.addEventListener("load", measure, { once: true }));
      if (onLinkHover) {
        doc.addEventListener("mouseover", (e) => {
          const a = (e.target as Element | null)?.closest?.("a[href]");
          onLinkHover(a ? a.getAttribute("href") : null);
        });
        doc.addEventListener("mouseleave", () => onLinkHover(null));
      }
    };
    el.addEventListener("load", onLoad);
    // srcdoc kan al geladen zijn
    if (el.contentDocument?.readyState === "complete") onLoad();
    return () => {
      el.removeEventListener("load", onLoad);
      ro?.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [srcdoc, onLinkHover]);
  return (
    <iframe
      ref={ref}
      title={title}
      srcDoc={srcdoc}
      sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin"
      referrerPolicy="no-referrer"
      loading="lazy"
      className={cn("block w-full border-0 bg-transparent", className)}
      style={{ height }}
      data-testid="webmail-frame"
    />
  );
}
