/** Nederlandse teksten voor de automatische activering van domeinen (badges en statusregels bij domeinen, maildomeinen en zones). */
import type { activationEn } from "./activation-en";

const overMinuten = (min: number) => (min <= 1 ? "binnen een minuut" : min < 60 ? `over ongeveer ${min} minuten` : `over ongeveer ${Math.round(min / 60)} uur`);

export const activationNl: typeof activationEn = {
  pending: "Nog niet actief, wacht op DNS",
  pendingShort: "Wacht op DNS",
  expired: "Niet actief, automatische controle gestopt",
  active: "Actief",
  issuing: "Certificaat wordt aangevraagd",
  auto: "We controleren automatisch: zodra de DNS klopt, wordt het domein vanzelf actief. Je hoeft nergens op te drukken.",
  autoShort: "We controleren automatisch.",
  lastCheck: (d) => `Laatst gecontroleerd ${d}.`,
  neverChecked: "Nog niet gecontroleerd.",
  nextCheck: (min) => `Volgende controle ${overMinuten(min)}.`,
  expiresAt: (d) => `De automatische controle stopt op ${d}.`,
  expiredText: "We hebben 14 dagen gecontroleerd zonder het record te vinden. Zet het record en klik op Controleer nu om opnieuw te beginnen.",
  needed: "Wat er in de DNS moet staan:",
  pointWeb: (ip) => `en een A-record voor de hostnaam naar ${ip} (of een CNAME naar het adres van de node).`,
  pointWebGeneric: "en een A/AAAA-record (of CNAME) voor de hostnaam dat naar de server wijst; zie de records hieronder.",
  zoneOldProvider: "Zet het record bij je huidige DNS-provider (waar het domein nu staat). Zet de nameservers pas om als de zone actief is.",
  manage: "Domeinen beheren",
  pendingDomains: (n) => (n === 1 ? "1 domein nog niet actief" : `${n} domeinen nog niet actief`),
  addedWaiting: (host) => `${host} is toegevoegd. We controleren automatisch en zetten het aan zodra de DNS klopt.`,
};
