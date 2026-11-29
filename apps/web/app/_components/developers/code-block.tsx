"use client";
import { CopyButton } from "@/app/_components/copy-button";
import { useT } from "@/app/_lib/i18n";

/** Codeblok met kopieerknop. */
export function CodeBlock({ children, testId, label }: { children: string; testId?: string; label?: string }) {
  const t = useT();
  return (
    <div className="relative min-w-0">
      <pre className="max-h-96 overflow-auto rounded-md border border-border bg-muted/40 p-3 pr-11 font-mono text-xs leading-relaxed" data-testid={testId} aria-label={label} tabIndex={0}>
        {children}
      </pre>
      <div className="absolute right-1.5 top-1.5">
        <CopyButton value={children} label={t.common.copy} />
      </div>
    </div>
  );
}
