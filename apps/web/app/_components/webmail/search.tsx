"use client";
import { Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { useMail, useFolderLabel } from "./store";

export const SEARCH_INPUT_ID = "webmail-search";

/** Zoekveld; Enter zoekt (IMAP SEARCH), Esc wist. Toont de filters als hulp. */
export function SearchBox({ className }: { className?: string }) {
  const t = useT().webmail;
  const { search, setSearch, folderInfo, folder } = useMail();
  const label = useFolderLabel();
  const [value, setValue] = useState(search ?? "");
  const [focus, setFocus] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => setValue(search ?? ""), [search]);
  const ops: Array<[string, string]> = [
    ["from:", t.search.opFrom],
    ["to:", t.search.opTo],
    ["subject:", t.search.opSubject],
    ["has:attachment", t.search.opAttachment],
    ["is:unread", t.search.opUnread],
    ["is:starred", t.search.opStarred],
    ["after:2026-01-01", t.search.opAfter],
    ["before:2026-01-01", t.search.opBefore],
  ];
  return (
    <form
      role="search"
      className={cn("relative", className)}
      onSubmit={(e) => {
        e.preventDefault();
        setSearch(value);
        ref.current?.blur();
      }}
    >
      <div className={cn("flex h-11 items-center rounded-xl border bg-muted/60 transition-[background-color,border-color,box-shadow] md:h-10", focus ? "border-ring bg-card shadow-sm ring-4 ring-ring/10" : "border-transparent hover:bg-muted")}>
        <Search aria-hidden className="ml-3 size-4 shrink-0 text-muted-foreground" />
        <input
          ref={ref}
          id={SEARCH_INPUT_ID}
          type="search"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onFocus={() => setFocus(true)}
          onBlur={() => setTimeout(() => setFocus(false), 120)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setValue("");
              setSearch(null);
              ref.current?.blur();
            }
          }}
          placeholder={t.search.placeholderIn(label(folderInfo, folder))}
          aria-label={t.search.placeholder}
          autoComplete="off"
          spellCheck={false}
          className="h-full min-w-0 flex-1 bg-transparent px-2.5 text-sm outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
          data-testid="webmail-search"
        />
        {value || search ? (
          <button
            type="button"
            onClick={() => {
              setValue("");
              setSearch(null);
            }}
            aria-label={t.search.clear}
            className="mr-1 grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        ) : (
          <kbd className="mr-2.5 hidden rounded-md border border-border bg-background/60 px-1.5 py-0.5 font-sans text-[11px] text-muted-foreground md:inline">/</kbd>
        )}
      </div>
      {focus && !value && (
        <div className="absolute inset-x-0 top-full z-30 mt-1.5 animate-fade rounded-xl border border-border bg-popover p-2 shadow-pop">
          <p className="px-2 pb-1.5 pt-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{t.search.operators}</p>
          <ul className="grid grid-cols-1 gap-0.5 sm:grid-cols-2">
            {ops.map(([op, desc]) => (
              <li key={op}>
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    const base = op.replace(/2026-01-01$/, "");
                    const v = base.endsWith(":") ? base : `${base} `;
                    setValue(v);
                    ref.current?.focus();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent"
                >
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-primary">{op.replace(/2026-01-01$/, "")}</code>
                  <span className="truncate text-muted-foreground">{desc}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </form>
  );
}
