"use client";
import { useEffect, useRef } from "react";

export type HotkeyMap = Record<string, (e: KeyboardEvent) => void>;

/** In een invoerveld of editor typt de gebruiker; dan geen sneltoetsen (behalve met Ctrl/Cmd). */
function typing(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  if (t.isContentEditable) return true;
  const tag = t.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (t as HTMLInputElement).type;
    return !["checkbox", "radio", "button", "submit"].includes(type);
  }
  return false;
}

/** Sleutel als "mod+k", "shift+?" valt weg: we gebruiken e.key ("?", "#", "j"). */
export function keyOf(e: KeyboardEvent): string {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  return mod ? `mod+${k}` : k;
}

/**
 * Globale sneltoetsen. `enabled` false = uit (bv. als een dialoog open is). Met Ctrl/Cmd werken ze ook
 * in invoervelden; zonder niet.
 */
export function useHotkeys(map: HotkeyMap, enabled = true) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const k = keyOf(e);
      if (!k.startsWith("mod+") && (typing(e) || e.altKey)) return;
      const fn = ref.current[k];
      if (!fn) return;
      e.preventDefault();
      fn(e);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
