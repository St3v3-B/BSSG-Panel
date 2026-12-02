/** Nederlandse teksten voor de installatiewizard van de mailserver (Beheer > Mail). */
import type { mailWizardEn } from "./mail-wizard-en";

export const mailWizardNl: typeof mailWizardEn = {
  title: "Mailserver instellen",
  intro: (host: string) => `Vijf stappen voordat je de mailserver voor ${host} aanzet. Per stap zie je wat er mis is en hoe je het oplost; controleer opnieuw na een wijziging.`,
  show: "Installatiewizard tonen",
  hide: "Installatiewizard verbergen",
  recheck: "Opnieuw controleren",
  checking: "Bezig met controleren…",
  state: { ok: "In orde", fail: "Actie nodig", warn: "Waarschuwing", unknown: "Niet gecontroleerd" },
  progress: (ok: number, total: number) => `${ok} van ${total} stappen in orde`,
  ready: "Alle stappen zijn in orde: je kunt de mailserver hierboven aanzetten.",
  steps: {
    hostname: "Hostnaam",
    ptr: "Reverse DNS (PTR)",
    dns: "DNS-records",
    certificate: "Certificaat",
    blacklists: "Blacklists",
  },
  help: {
    hostname: (host: string) => `De hostnaam van de machine hoort de mail-hostnaam ${host} te zijn (een volledige naam met domein, FQDN). Mailservers stellen zich daarmee aan elkaar voor en sommige controles vergelijken hem met de PTR.`,
    ptr: (host: string) => `De reverse DNS (PTR) van het publieke IP-adres moet precies ${host} zijn, en ${host} moet terugwijzen naar dat IP. De PTR stel je in bij de provider van het IP-adres (controlepaneel of support van je hoster), niet in je DNS-zone. Het panel controleert via de publieke resolvers 1.1.1.1 en 8.8.8.8, niet via de resolver van deze server.`,
    dns: (_host: string) => "De records van de mailserver zelf (A/AAAA van de mail-hostnaam, SPF) en van je maildomeinen (MX, SPF, DKIM, DMARC). Staat het domein op de eigen DNS van het panel of in een gekoppelde Cloudflare-zone, dan zet het panel ze zelf.",
    certificate: (host: string) => `Caddy vraagt het certificaat voor ${host} aan zodra de A-record naar deze server wijst en poort 80 bereikbaar is. Klopt de DNS, dan laat het panel Caddy meteen opnieuw proberen (zonder herstart) en herlaadt het Postfix en Dovecot zodra het certificaat er is.`,
    blacklists: (_host: string) => "Het IP-adres mag niet op een blacklist staan, anders weigeren andere mailservers je mail. Vraag verwijdering aan via de link van de lijst.",
  },
  hostname: {
    current: "Huidige hostnaam",
    unknown: "De daemon gaf de hostnaam niet door (oudere versie). Controleer opnieuw na het bijwerken van de node.",
    notFqdn: (h: string) => `De hostnaam "${h}" heeft geen domeindeel.`,
    mismatch: (h: string, host: string) => `De hostnaam is "${h}", niet ${host}.`,
    loopback: (ip: string, host: string) => `/etc/hosts zet ${host} op ${ip}. De server vindt zijn eigen mailnaam dan op het loopback-adres, waardoor controles en de HELO-naam afwijken van wat de rest van internet ziet. Haal ${host} uit die regel (laat daar alleen de korte naam of localhost staan).`,
    fix: "Commando's (als root op de server)",
  },
  dns: {
    failing: "Ontbreekt of klopt niet",
    domains: "Maildomeinen met DNS-fouten",
    auto: "Records automatisch zetten",
    autoDone: (set: number, manual: number) => `${set} gezet door het panel, ${manual} zelf te zetten.`,
    manual: "Zet deze records bij je DNS-provider:",
    allOk: "Alle records van de mailserver kloppen.",
    openDomains: "Maildomeinen openen",
  },
  ptrValue: "Instellen bij je hoster",
  details: "Details",
  hint: "Hint",
};
