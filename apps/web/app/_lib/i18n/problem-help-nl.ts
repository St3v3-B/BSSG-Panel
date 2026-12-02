/** Teksten van de probleemhulp op de serverpagina. */
import type { problemHelpEn } from "./problem-help-en";

export const problemHelpNl: typeof problemHelpEn = {
  crashed: (at, code) => `De server is gecrasht (${at}${code !== null ? `, exitcode ${code}` : ""}).`,
  stopped: "De server is gestopt door een probleem.",
  unknown: "We herkennen de oorzaak niet. Bekijk de laatste regels in de console.",
  causes: {
    memory_limit: { title: "Het geheugen was op en het systeem stopte de server.", fix: "Geef de server meer RAM, of gebruik minder plugins, mods of spelers." },
    out_of_memory: { title: "Het programma had te weinig geheugen.", fix: "Geef de server meer RAM, of gebruik minder plugins of mods." },
    eula: { title: "De EULA van Minecraft is nog niet geaccepteerd.", fix: "Open eula.txt bij Bestanden, zet eula=true en start de server opnieuw." },
    disk_full: { title: "De schijfruimte is op.", fix: "Verwijder bestanden die je niet nodig hebt, of vraag om meer schijfruimte." },
    java_version: { title: "De Java-versie is te oud.", fix: "Kies een nieuwere Java-versie, of een plugin of mod die bij je versie past." },
    port_in_use: { title: "De poort is al in gebruik.", fix: "Gebruik de poort die het panel aan deze server gaf. Pas hem niet aan in de instellingen van de game." },
    missing_jar: { title: "Het startbestand ontbreekt of is kapot.", fix: "Kijk bij Instellingen of de bestandsnaam klopt. Installeer de server anders opnieuw; maak eerst een backup." },
    missing_dependency: { title: "Een plugin of mod mist iets dat hij nodig heeft:", fix: "Installeer wat ontbreekt, of verwijder de plugin of mod." },
    mod_conflict: { title: "Sommige mods werken niet samen.", fix: "Bekijk in de console welke mods het zijn. Werk ze bij of haal er een weg." },
    plugin_error: { title: "Een plugin kan niet starten:", fix: "Werk de plugin bij, of haal hem tijdelijk weg en start opnieuw." },
    world_damaged: { title: "De wereld kan niet worden geladen.", fix: "Zet een backup terug. Maak eerst een kopie van de wereld." },
    node_module: { title: "Er ontbreekt een bestand of pakket:", fix: "Kijk of het in package.json staat en installeer de server opnieuw; maak eerst een backup." },
    database: { title: "De database is niet te bereiken of het wachtwoord klopt niet.", fix: "Vergelijk de gegevens in je configuratie met die bij Databases." },
    config_error: { title: "Er zit een fout in een configuratiebestand.", fix: "Bekijk in de console welk bestand en welke regel het is, en herstel die." },
    permission: { title: "De server mag een bestand niet openen.", fix: "Bekijk in de console welk bestand het is. Upload het opnieuw of verwijder het." },
    hang: { title: "De server bleef te lang hangen.", fix: "Vaak vraagt een plugin of mod te veel. Haal de laatst toegevoegde weg of geef meer CPU." },
  },
};
