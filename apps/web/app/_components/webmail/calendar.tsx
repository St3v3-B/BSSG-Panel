"use client";
/**
 * Agenda en contacten in de webmail (alleen lezen): verbindingsgegevens voor CalDAV/CardDAV-programma's, de komende
 * afspraken en de contacten uit Radicale. Bewerken gebeurt in een agenda-/contactenprogramma (de webmail is geen
 * tweede agenda-editor; zo blijft er één bron en hoeft de webmail geen iCalendar te schrijven).
 */
import { CalendarDays, Contact, MapPin } from "lucide-react";
import { useState } from "react";
import { CopyPill } from "@/app/_components/mail/primitives";
import { useLocale, useT } from "@/app/_lib/i18n";
import { wm } from "./trpc";

export function CalendarTab() {
  const t = useT().webmail.dav;
  const { locale } = useLocale();
  const info = wm.dav.info.useQuery();
  const [search, setSearch] = useState("");
  const events = wm.dav.events.useQuery({ days: 30 }, { enabled: !!info.data?.enabled });
  const contacts = wm.dav.contacts.useQuery({ search: search.trim() || undefined }, { enabled: !!info.data?.enabled });
  const fmt = (d: Date, allDay: boolean) =>
    new Intl.DateTimeFormat(locale === "nl" ? "nl-NL" : "en-GB", allDay ? { weekday: "short", day: "numeric", month: "short" } : { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Amsterdam" }).format(d);
  if (!info.data) return <p className="text-sm text-muted-foreground">…</p>;
  if (!info.data.enabled) return <p className="text-sm text-muted-foreground" data-testid="webmail-dav-off">{t.off}</p>;
  return (
    <div className="space-y-6" data-testid="webmail-dav">
      <section className="space-y-2">
        <h3 className="font-semibold">{t.connect}</h3>
        <p className="text-sm text-muted-foreground">{t.connectHint}</p>
        <dl className="grid gap-2 text-sm sm:grid-cols-[9rem_1fr]">
          <dt className="text-muted-foreground">{t.server}</dt>
          <dd className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 truncate font-mono text-xs">{info.data.serverUrl}</code>
            <CopyPill value={info.data.serverUrl ?? ""} label={t.server} />
          </dd>
          <dt className="text-muted-foreground">{t.username}</dt>
          <dd className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 truncate font-mono text-xs">{info.data.username}</code>
            <CopyPill value={info.data.username} label={t.username} />
          </dd>
          <dt className="text-muted-foreground">{t.password}</dt>
          <dd>{t.passwordHint}</dd>
        </dl>
      </section>
      <section className="space-y-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <CalendarDays className="size-4 text-primary" aria-hidden /> {t.upcoming}
        </h3>
        {events.data?.length ? (
          <ul className="divide-y divide-border rounded-xl border border-border" data-testid="webmail-dav-events">
            {events.data.map((e) => (
              <li key={`${e.calendar}:${e.uid}`} className="flex gap-3 px-3 py-2 text-sm">
                <span className="w-36 shrink-0 tabular-nums text-muted-foreground">{fmt(e.start, e.allDay)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{e.summary || t.noTitle}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {e.calendar}
                    {e.location && (
                      <>
                        {" · "}
                        <MapPin className="inline size-3" aria-hidden /> {e.location}
                      </>
                    )}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{events.isLoading ? "…" : t.noEvents}</p>
        )}
      </section>
      <section className="space-y-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <Contact className="size-4 text-primary" aria-hidden /> {t.contacts}
        </h3>
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t.search} aria-label={t.search} className="h-9 w-full max-w-sm rounded-lg border border-input bg-background/40 px-3 text-sm" />
        {contacts.data?.length ? (
          <ul className="grid gap-2 sm:grid-cols-2" data-testid="webmail-dav-contacts">
            {contacts.data.map((c) => (
              <li key={`${c.addressBook}:${c.uid}`} className="rounded-xl border border-border px-3 py-2 text-sm">
                <div className="truncate font-medium">{c.name || c.emails[0]}</div>
                {c.organization && <div className="truncate text-xs text-muted-foreground">{c.organization}</div>}
                {c.emails.map((m) => (
                  <div key={m} className="truncate font-mono text-xs">
                    {m}
                  </div>
                ))}
                {c.phones.map((p) => (
                  <div key={p} className="truncate text-xs text-muted-foreground">
                    {p}
                  </div>
                ))}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{contacts.isLoading ? "…" : t.noContacts}</p>
        )}
      </section>
    </div>
  );
}
