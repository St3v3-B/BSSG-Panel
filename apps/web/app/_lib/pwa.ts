"use client";
/**
 * PWA-hulpjes: service worker registreren (/sw.js, alleen Web Push; geen caching), de installatieprompt van de
 * browser bewaren (`beforeinstallprompt`) en Web Push aan/uit zetten op dit apparaat.
 */
import { useEffect, useState } from "react";

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const g = globalThis as unknown as { __panelInstall?: InstallPromptEvent | null; __panelInstallSubs?: Set<() => void>; __panelPwaInit?: boolean };
const subs = () => (g.__panelInstallSubs ??= new Set());

export const pushSupported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** Eén keer per pagina: service worker registreren en de installatieprompt opvangen. */
export function initPwa(): void {
  if (typeof window === "undefined" || g.__panelPwaInit) return;
  g.__panelPwaInit = true;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    g.__panelInstall = e as InstallPromptEvent;
    for (const f of subs()) f();
  });
  window.addEventListener("appinstalled", () => {
    g.__panelInstall = null;
    for (const f of subs()) f();
  });
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
}

/** Installeerknop: null zolang de browser geen prompt aanbiedt (al geïnstalleerd, of niet ondersteund). */
export function useInstallPrompt(): (() => Promise<void>) | null {
  const [ev, setEv] = useState<InstallPromptEvent | null>(() => g.__panelInstall ?? null);
  useEffect(() => {
    const f = () => setEv(g.__panelInstall ?? null);
    subs().add(f);
    f();
    return () => void subs().delete(f);
  }, []);
  if (!ev) return null;
  return async () => {
    await ev.prompt();
    await ev.userChoice.catch(() => null);
    g.__panelInstall = null;
    for (const f of subs()) f();
  };
}

/** Base64url (VAPID-sleutel) → bytes voor `applicationServerKey`. */
export function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function registration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration("/");
  if (existing) return existing;
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  return navigator.serviceWorker.ready;
}

/** Abonnement van dit apparaat (of null). */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration("/");
  return (await reg?.pushManager.getSubscription()) ?? null;
}

export type SubscribeResult = { ok: true; json: { endpoint: string; keys: { p256dh: string; auth: string } } } | { ok: false; reason: "unsupported" | "insecure" | "denied" };

/** Toestemming vragen en abonneren met de VAPID-sleutel van het panel. */
export async function subscribePush(publicKey: string): Promise<SubscribeResult> {
  if (!pushSupported()) return { ok: false, reason: "unsupported" };
  if (!window.isSecureContext) return { ok: false, reason: "insecure" };
  const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
  if (perm !== "granted") return { ok: false, reason: "denied" };
  const reg = await registration();
  let sub = await reg.pushManager.getSubscription();
  // Andere sleutel (bijvoorbeeld na een herinstallatie van het panel): opnieuw abonneren.
  const key = b64urlToBytes(publicKey);
  const cur = sub?.options.applicationServerKey;
  if (sub && cur && !sameBytes(new Uint8Array(cur), key)) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const j = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  return { ok: true, json: { endpoint: j.endpoint ?? sub.endpoint, keys: { p256dh: j.keys?.p256dh ?? "", auth: j.keys?.auth ?? "" } } };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
