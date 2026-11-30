"use client";
import { useEffect, useId } from "react";
import { trpc } from "@/lib/trpc";
import { PRODUCT_NAME, productVersionLabel } from "@panel/api/schemas";
import { cn } from "@/lib/utils";
import { Badge } from "@/app/_components/ui/badge";

/** Relatieve luminantie van een #rrggbb-kleur (WCAG). */
function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

/** localStorage-sleutel met de accentkleur (#rrggbb), gedeeld met phpMyAdmin op /phpmyadmin/. */
export const ACCENT_KEY = "panel_accent";

/** Zet de accentkleur uit de instellingen als --primary. */
export function BrandingEffect() {
  const branding = trpc.auth.branding.useQuery(undefined, { staleTime: 60_000 });
  const accent = branding.data?.accentColor;
  useEffect(() => {
    if (!accent || !/^#[0-9a-fA-F]{6}$/.test(accent)) return;
    // Ook voor phpMyAdmin (zelfde domein): panel-theme.js daar leest deze sleutel en neemt de accentkleur over.
    try {
      localStorage.setItem(ACCENT_KEY, accent);
    } catch {
      /* geen storage */
    }
    const root = document.documentElement;
    root.style.setProperty("--primary", accent);
    root.style.setProperty("--primary-foreground", luminance(accent) > 0.35 ? "oklch(0.145 0 0)" : "oklch(0.985 0 0)");
  }, [accent]);
  return null;
}

/** Het Harbor-anker (zie public/brand/logo-mark.svg), gekleurd met de accentkleur van het panel. */
export function LogoMark({ className }: { className?: string }) {
  const id = useId();
  return (
    <svg viewBox="0 0 64 64" aria-hidden className={cn("shrink-0", className)}>
      <defs>
        <linearGradient id={id} x1="12" y1="4" x2="52" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0" style={{ stopColor: "color-mix(in oklab, var(--primary) 60%, white)" }} />
          <stop offset=".55" style={{ stopColor: "var(--primary)" }} />
          <stop offset="1" style={{ stopColor: "color-mix(in oklab, var(--primary) 35%, #22d3ee)" }} />
        </linearGradient>
      </defs>
      <g fill="none" stroke={`url(#${id})`} strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="32" cy="11" r="5.5" />
        <path d="M32 16.5V55" />
        <path d="M22 25h20" />
        <path d="M11 35c1 12.5 9.5 20 21 20s20-7.5 21-20" />
        <path d="M6.5 40.5 11 34l5.5 5.5M47.5 39.5 53 34l4.5 6.5" />
      </g>
    </svg>
  );
}

export function BrandMark({ className, size = "md", showName = true, stacked = false }: { className?: string; size?: "md" | "lg"; showName?: boolean; stacked?: boolean }) {
  const branding = trpc.auth.branding.useQuery(undefined, { staleTime: 60_000 });
  const name = branding.data?.panelName;
  const logo = branding.data?.logoUrl;
  const box = size === "lg" ? (stacked ? "size-20" : "size-14") : "size-8";
  return (
    <span className={cn("flex min-w-0 items-center gap-2.5", stacked && "flex-col gap-4", className)}>
      {logo ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logo} alt="" className={cn(box, "shrink-0 rounded-lg object-contain")} />
      ) : (
        <LogoMark className={cn(box, "drop-shadow-[0_4px_14px_var(--surface-glow)]")} />
      )}
      <span className={cn("truncate font-semibold tracking-tight", size === "lg" ? "text-3xl" : "text-base", stacked && "brand-text text-3xl font-bold sm:text-4xl", !showName && "sr-only")} data-testid="panel-name">
        {name ?? " "}
      </span>
    </span>
  );
}

/** "beta" -> "Beta". */
const stageName = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Klein label naast de versie (bv. "Beta"), uit auth.branding.stage (bestand STAGE in de repo); niets zonder label. */
export function StageBadge({ className }: { className?: string }) {
  const stage = trpc.auth.branding.useQuery(undefined, { staleTime: 60_000 }).data?.stage;
  if (!stage) return null;
  return (
    <Badge variant="info" className={cn("px-1.5 py-0 text-[0.65rem] font-semibold uppercase tracking-wide", className)} data-testid="stage-badge">
      {stageName(stage)}
    </Badge>
  );
}

/** "Harbor Panel 0.9.0" met het label als badge (zijbalk, setup, dashboard, Updates). */
export function ProductVersion({ className }: { className?: string }) {
  const b = trpc.auth.branding.useQuery(undefined, { staleTime: 60_000 }).data;
  if (!b) return null;
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs text-muted-foreground", className)} title={productVersionLabel(b.version, b.stage)} data-testid="product-version">
      <span>{b.version ? `${PRODUCT_NAME} ${b.version}` : PRODUCT_NAME}</span>
      <StageBadge />
    </span>
  );
}
