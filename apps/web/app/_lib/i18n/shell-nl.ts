/** Nederlandse teksten van het paginakader: de twee werkruimtes (Panel en Beheer), hun navigatiegroepen en de opgesplitste instellingenpagina's. Moet passen bij `shell-en.ts`. */
import type { shellEn } from "./shell-en";

export const shellNl: typeof shellEn = {
  ws: {
    label: "Werkruimte",
    panel: "Panel",
    admin: "Beheer",
    panelHint: "Je eigen servers, websites en account",
    adminHint: "Het hele panel beheren",
    toPanel: "Naar Panel",
    toAdmin: "Naar Beheer",
    banner: "Beheer",
    bannerHint: "Wijzigingen hier gelden voor alle gebruikers",
  },
  groups: {
    services: "Diensten",
    usage: "Verbruik en facturatie",
    account: "Account en API",
    overview: "Overzicht",
    infra: "Servers en infrastructuur",
    users: "Gebruikers en facturatie",
    mail: "Mail",
    system: "Systeeminstellingen",
    toggle: (name: string) => `${name} tonen of verbergen`,
  },
  items: {
    api: "API",
    billingSettings: "Facturatie-instellingen",
    features: "Functies",
    login: "Inloggen (Discord)",
    notifications: "Meldingen",
    terminal: "Terminal en SSH",
    curseforge: "CurseForge",
    mailHost: "Mailserver",
  },
  pages: {
    general: { title: "Algemeen", description: "Naam, logo, accentkleur, standaardlimieten, de MOTD van slapende servers en hoe lang activiteit bewaard blijft." },
    features: { title: "Functies", description: "Zet uit wat je niet gebruikt: het verdwijnt uit de menu's en de server weigert het." },
    login: { title: "Inloggen (Discord)", description: "Inloggen met Discord en de optionele Discord-bot." },
    notifications: { title: "Meldingen", description: "De admin-webhook die elke gebeurtenis ontvangt, en de standaard verbruiksalarmen voor nieuwe servers." },
    terminal: { title: "Terminal en SSH", description: "Of gebruikers een webterminal of SSH-shell voor hun servers mogen openen." },
    curseforge: { title: "CurseForge", description: "De API-sleutel om CurseForge-mods en -modpacks te zoeken en te installeren." },
    mailHost: { title: "Mailserver", description: "De hostnaam en de publieke IP's van de mailserver." },
  },
  palette: {
    pages: (ws: string) => `Pagina's · ${ws}`,
    inWorkspace: (group: string, ws: string) => `${group} · ${ws}`,
  },
  notifAdmin: "Beheer",
};
