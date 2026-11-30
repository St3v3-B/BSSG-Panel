/** Nederlandse teksten: maildomein uit een domein dat de gebruiker al heeft (docs/mail.md, "Domein uit je eigen DNS"). */
import type { mailFromDnsEn } from "./mail-from-dns-en";

export const mailFromDnsNl: typeof mailFromDnsEn = {
  title: "Jouw domeinen",
  text: "Kies een domein dat je al in het panel hebt. Eén klik voegt het toe.",
  adminText: "Domeinen in het panel zonder mail. Kies er een om het domein in te vullen.",
  orManual: "Of typ een ander domein",
  badge: {
    ownDns: "Eigen DNS: records gaan vanzelf",
    verified: "Al geverifieerd",
    manual: "Records zelf zetten",
  },
  source: { zone: "DNS-zone", zone_shared: "Gedeelde zone", web: "Website", mail: "Subdomein van je mail" },
  owner: (name: string) => `Eigenaar: ${name}`,
  full: "Je hebt het maximale aantal maildomeinen bereikt.",
  conflictBadge: "Bestaande mailrecords",
  conflict: {
    title: (d: string) => `${d} heeft al mail ergens anders`,
    ownDnsText: "Deze records wijzen naar een andere mailprovider. Houd je ze, dan blijft de mail daar binnenkomen; vervang je ze, dan komt de mail in het panel.",
    otherText: "Dit domein ontvangt mail bij een andere provider. Mail komt hier pas binnen als je het MX-record bij je DNS-provider aanpast.",
    kind: { mx: "MX", spf: "SPF", dmarc: "DMARC" },
    replace: "Vervangen door de mailrecords van het panel",
    keep: "Toevoegen en mijn records houden",
    add: "Toch toevoegen",
    cancel: "Annuleren",
  },
  ready: {
    title: (d: string) => `Mail voor ${d} is klaar`,
    text: "Het panel heeft de mailrecords in je zone gezet (MX, SPF, DKIM, DMARC, MTA-STS, TLS-RPT en autoconfig). De controle hieronder wordt groen zodra de rest van het internet ze ziet; maak daarna je mailboxen.",
    conflictText: "Een paar eigen records botsen nog met de mailrecords van het panel. Vervang ze hieronder of in de DNS-zone.",
  },
  replaceNow: "Botsende records vervangen",
  zone: {
    enable: "Mail aanzetten voor dit domein",
    active: "Mail is actief",
    hint: "Voegt dit domein toe als maildomein; het panel zet de mailrecords in deze zone.",
  },
};
