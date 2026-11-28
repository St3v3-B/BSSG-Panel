"use client";
/**
 * Thema van de webmail: systeem / licht / donker. Lokaal bewaard (webmail_theme, ook vóór de eerste paint via
 * WEBMAIL_THEME_SCRIPT) en, na inloggen, in settings.theme zodat het op elk apparaat gelijk is.
 */
import { Monitor, Moon, Sun } from "lucide-react";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";

export type WebmailThemeChoice = "system" | "light" | "dark";
export const WEBMAIL_THEME_KEY = "webmail_theme";

export const WEBMAIL_THEME_SCRIPT = `try{var t=localStorage.getItem("${WEBMAIL_THEME_KEY}")||"system";var d=t==="dark"||(t==="system"&&matchMedia("(prefers-color-scheme: dark)").matches);var e=document.documentElement;e.classList.toggle("dark",d);e.classList.toggle("light",!d)}catch(e){}`;

const listeners = new Set<() => void>();
function read(): WebmailThemeChoice {
  try {
    const v = localStorage.getItem(WEBMAIL_THEME_KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}
function systemDark() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}
export function applyWebmailTheme(choice: WebmailThemeChoice) {
  const dark = choice === "dark" || (choice === "system" && systemDark());
  const el = document.documentElement;
  el.classList.toggle("dark", dark);
  el.classList.toggle("light", !dark);
}
export function setWebmailTheme(choice: WebmailThemeChoice) {
  try {
    localStorage.setItem(WEBMAIL_THEME_KEY, choice);
  } catch {
    /* geen storage */
  }
  applyWebmailTheme(choice);
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Huidige keuze + of het nu donker is. */
export function useWebmailTheme(): { choice: WebmailThemeChoice; dark: boolean; set: (c: WebmailThemeChoice) => void } {
  const choice = useSyncExternalStore(subscribe, read, () => "system" as const);
  const dark = useSyncExternalStore(
    subscribe,
    () => document.documentElement.classList.contains("dark"),
    () => true,
  );
  // Systeemthema volgen zolang "systeem" gekozen is.
  useEffect(() => {
    if (choice !== "system" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = () => {
      applyWebmailTheme("system");
      listeners.forEach((l) => l());
    };
    mq.addEventListener?.("change", on);
    return () => mq.removeEventListener?.("change", on);
  }, [choice]);
  const set = useCallback((c: WebmailThemeChoice) => setWebmailTheme(c), []);
  return { choice, dark, set };
}

/** Ronde knop: wisselt tussen licht en donker. */
export function WebmailThemeButton({ className }: { className?: string }) {
  const { dark, set } = useWebmailTheme();
  const t = useT();
  return (
    <button
      type="button"
      onClick={() => set(dark ? "light" : "dark")}
      aria-label={dark ? t.theme.toLight : t.theme.toDark}
      title={dark ? t.theme.toLight : t.theme.toDark}
      className={cn("grid size-10 place-items-center rounded-lg border border-input bg-card/40 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground md:size-8", className)}
    >
      {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </button>
  );
}

export const THEME_ICONS = { system: Monitor, light: Sun, dark: Moon } as const;
