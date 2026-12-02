/** Nederlandse teksten voor de bereikbaarheidstest van game-poorten en SFTP (serverpagina, serverkaart, nodepagina). */
import type { portCheckEn } from "./port-check-en";

export const portCheckNl: typeof portCheckEn = {
  title: "Bereikbaarheid",
  intro: "Kunnen spelers deze server vanaf internet bereiken? We testen elke poort van buitenaf.",
  sftpTitle: "SFTP-bereikbaarheid",
  sftpIntro: "Test of de SFTP-poort van deze node vanaf internet bereikbaar is.",
  test: "Bereikbaarheid testen",
  testing: "Bezig met testen…",
  never: "Nog niet getest.",
  checkedAt: (d) => `Getest ${d}`,
  fromPanel: "gemeten vanaf het panel",
  fromNode: (name) => `gemeten vanaf node ${name}`,
  open: "Open",
  closed: "Dicht",
  unknown: "Onbekend",
  reason: {
    refused: "verbinding geweigerd",
    timeout: "geen antwoord",
    no_reply: "geen antwoord (UDP)",
    error: "test mislukt",
  },
  unavailable: {
    NO_EXTERNAL_VANTAGE: "Kon niet van buitenaf testen: het panel draait op dezelfde host of achter hetzelfde publieke IP als deze node, en er is geen andere online node met een ander IP.",
    SERVER_OFFLINE: "De server draait niet, dus zijn poorten zijn niet gepubliceerd. Start de server en test opnieuw.",
    NO_PORTS: "Deze server heeft geen poorten om te testen.",
    NODE_IP_UNKNOWN: "Het publieke IP van de node is onbekend (zet NODE_PUBLIC_IP), dus we kunnen niet testen.",
  },
  udpUnknown: "UDP zonder antwoord zegt weinig: veel games antwoorden alleen echte clients. Onbekend is geen fout.",
  forward: (port, proto, ip) => `Zet poort ${port}/${proto} in je router door naar ${ip}.`,
  forwardUnknownLan: (port, proto) => `Zet poort ${port}/${proto} in je router door naar het lokale IP-adres van de node.`,
  firewall: (port, proto) => `Open poort ${port}/${proto} in de firewall van de node (en die van je hostingprovider).`,
  warnTitle: "Sommige poorten zijn van buitenaf niet bereikbaar",
  warnText: "Spelers op internet kunnen waarschijnlijk niet verbinden. Zie de stappen hieronder.",
  badge: (n) => (n === 1 ? "1 poort dicht" : `${n} poorten dicht`),
};
