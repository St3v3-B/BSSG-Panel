/** Nederlandse teksten voor UPnP (nodepagina): poorten openen in de thuisrouter. */
import type { upnpEn } from "./upnp-en";

export const upnpNl: typeof upnpEn = {
  title: "Poorten openen in de router (UPnP)",
  intro: "Voor een node bij je thuis: het panel vraagt je router om poorten te openen. Niet nodig op een VPS. UPnP moet aan staan in de router.",
  unsupported: "De daemon op deze node is te oud. Werk eerst de node bij.",
  enable: "Poorten automatisch openen",
  kinds: { games: "Gameservers", sftp: "SFTP", web: "Websites (80 en 443)", mail: "Mail" },
  gamesNote: "De poort van een gameserver is open als de server draait of slaapt. Staat de server achter een proxy op dezelfde node, dan blijft zijn hoofdpoort dicht.",
  mailNote: "Veel internetproviders blokkeren thuis mail op poort 25. Daar verandert UPnP niets aan.",
  security: "Staat UPnP aan in je router, dan kunnen andere apparaten in huis vaak ook poorten openen. Het panel opent nooit SSH, databases of zijn eigen beheerpoorten.",
  save: "Opslaan",
  saved: "Opgeslagen. De router wordt bijgewerkt.",
  state: { off: "Uit", working: "Bezig", ok: "Aan", no_gateway: "Geen router gevonden", public_ip: "Niet nodig", error: "Fout" },
  noGateway: "Geen router met UPnP gevonden. Zet UPnP aan in de router en controleer de firewall van deze machine.",
  publicIp: "Deze machine heeft een publiek IP-adres. Er is dus geen thuisrouter om in te stellen.",
  doubleNat: "Je router heeft zelf geen publiek IP-adres. Misschien zit er een tweede router tussen, of deelt je provider een adres met meerdere klanten. Poorten blijven dan waarschijnlijk onbereikbaar.",
  leftover: (n) => `Er staan nog ${n} poorten open in de router. Het panel blijft proberen ze te sluiten.`,
  router: (gw, ext) => `Router ${gw}, internetadres ${ext}`,
  port: "Poort",
  usedBy: "Voor",
  result: "In de router",
  portState: { open: "Open", conflict: "Al bezet in de router. Heb je de poort daar zelf naar deze node gezet, dan is dat goed", error: "Mislukt", pending: "Wacht" },
  testNote: "Open betekent hier: de router heeft het geaccepteerd. Controleer met de bereikbaarheidstest of het vanaf internet werkt.",
};
