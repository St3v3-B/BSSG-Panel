"use client";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ChevronLeft, ChevronRight, Download, X } from "lucide-react";
import { useEffect } from "react";
import { useT } from "@/app/_lib/i18n";
import { formatSize } from "./lib/mail-utils";
import type { WebmailAttachment } from "./types";

export const isPreviewable = (a: WebmailAttachment) => /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(a.contentType) || a.contentType === "application/pdf";

/** Volledig scherm: afbeelding of pdf, met pijltjes tussen de bijlagen. */
export function Lightbox({ files, index, onIndex, onClose }: { files: WebmailAttachment[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const t = useT().webmail;
  const a = files[index]!;
  const previewable = files.map(isPreviewable);
  const step = (d: number) => {
    for (let i = index + d; i >= 0 && i < files.length; i += d) if (previewable[i]) return onIndex(i);
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") step(1);
      if (e.key === "ArrowLeft") step(-1);
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });
  const src = `${a.downloadUrl}&inline=1`;
  return (
    <DialogPrimitive.Root open onOpenChange={(o) => !o && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[60] animate-fade bg-black/85 backdrop-blur-md" />
        <DialogPrimitive.Content className="fixed inset-0 z-[60] flex animate-fade flex-col outline-none" data-testid="webmail-lightbox" aria-describedby={undefined}>
          <div className="flex items-center gap-3 px-4 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))] text-white">
            <DialogPrimitive.Title className="min-w-0 flex-1 truncate text-sm font-medium">
              {a.filename} <span className="font-normal text-white/60">· {formatSize(a.size)}</span>
            </DialogPrimitive.Title>
            <a href={a.downloadUrl} download={a.filename} aria-label={t.reader.download} title={t.reader.download} className="grid size-10 place-items-center rounded-full text-white/80 hover:bg-white/10 hover:text-white">
              <Download className="size-5" />
            </a>
            <DialogPrimitive.Close aria-label={t.reader.lightboxClose} className="grid size-10 place-items-center rounded-full text-white/80 hover:bg-white/10 hover:text-white">
              <X className="size-5" />
            </DialogPrimitive.Close>
          </div>
          <div className="relative flex min-h-0 flex-1 items-center justify-center px-4 pb-[max(1rem,env(safe-area-inset-bottom))]" onClick={(e) => e.target === e.currentTarget && onClose()}>
            {a.contentType === "application/pdf" ? (
              <iframe src={src} title={a.filename} className="h-full w-full max-w-5xl rounded-lg bg-white shadow-2xl" />
            ) : isPreviewable(a) ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={src} alt={a.filename} className="max-h-full max-w-full rounded-lg object-contain shadow-2xl" />
            ) : (
              <p className="text-white/70">{t.reader.noPreview}</p>
            )}
            {files.length > 1 && (
              <>
                <button type="button" onClick={() => step(-1)} aria-label={t.reader.lightboxPrev} className="absolute left-3 top-1/2 grid size-12 -translate-y-1/2 place-items-center rounded-full bg-white/10 text-white backdrop-blur hover:bg-white/20 disabled:opacity-30" disabled={!previewable.slice(0, index).some(Boolean)}>
                  <ChevronLeft className="size-6" />
                </button>
                <button type="button" onClick={() => step(1)} aria-label={t.reader.lightboxNext} className="absolute right-3 top-1/2 grid size-12 -translate-y-1/2 place-items-center rounded-full bg-white/10 text-white backdrop-blur hover:bg-white/20 disabled:opacity-30" disabled={!previewable.slice(index + 1).some(Boolean)}>
                  <ChevronRight className="size-6" />
                </button>
              </>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
