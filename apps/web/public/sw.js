/*
 * Service worker van het panel (PWA). Bewust geen caching van pagina's of API-antwoorden: het panel is altijd live,
 * en gecachete gegevens van een andere gebruiker op hetzelfde apparaat zouden lekken. Alleen Web Push:
 * - push: versleuteld bericht van het panel (JSON: title, body, link, tag, level) → systeemmelding;
 * - notificationclick: open (of focus) het panel op `link` (alleen paden binnen dit panel).
 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "Panel", body: event.data ? event.data.text() : "" };
  }
  const title = typeof data.title === "string" && data.title ? data.title : "Panel";
  const options = {
    body: typeof data.body === "string" ? data.body : "",
    tag: typeof data.tag === "string" && data.tag ? data.tag : undefined,
    renotify: !!data.tag,
    icon: "/brand/icon-192.png",
    badge: "/brand/icon-192.png",
    data: { link: typeof data.link === "string" ? data.link : "/" },
    requireInteraction: data.level === "error",
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const raw = (event.notification.data && event.notification.data.link) || "/";
  // Alleen eigen paden: nooit naar een ander domein springen.
  const path = typeof raw === "string" && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
  const url = new URL(path, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (new URL(c.url).origin === self.location.origin && "focus" in c) {
          if ("navigate" in c) c.navigate(url).catch(() => {});
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
