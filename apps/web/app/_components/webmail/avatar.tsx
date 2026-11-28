"use client";
import { cn } from "@/lib/utils";
import { hueFor, initials } from "./lib/mail-utils";

/** Rond avatar met initialen in een vaste kleur per afzender. */
export function SenderAvatar({ name, address, size = 36, className }: { name?: string | null; address: string; size?: number; className?: string }) {
  const h = hueFor(address);
  return (
    <span
      aria-hidden
      className={cn("wm-avatar relative inline-grid shrink-0 select-none place-items-center rounded-full font-semibold tracking-tight", className)}
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.38),
        ["--h" as string]: h,
      }}
    >
      {initials(name, address)}
    </span>
  );
}
