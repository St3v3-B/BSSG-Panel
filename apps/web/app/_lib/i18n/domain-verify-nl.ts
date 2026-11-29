/** Nederlandse teksten van de domeinverificatie (domeinpagina). */
import type { domainVerifyEn } from "./domain-verify-en";

export const domainVerifyNl: typeof domainVerifyEn = {
  title: "Bewijs dat dit domein van jou is",
  text: "Tot dan vraagt het panel geen certificaat aan en wijst het domein niet naar je site. Zet dit TXT-record bij je domeinprovider en klik op Controleer nu:",
  hint: "Eén record op het hoofddomein dekt al zijn subdomeinen. Een record direct op de hostnaam (of een niveau ertussen) werkt ook.",
  addHint: (value) => `Nieuwe domeinen vragen een eigendomsbewijs: een TXT-record _bssg-verify.<domein> met de waarde ${value}. Staat het er al, dan is het domein meteen actief.`,
  checkNow: "Controleer nu",
  force: "Markeer als geverifieerd (admin)",
  badge: "Niet geverifieerd",
  status: { ok: "gevonden", missing: "nog niet gevonden", wrong: "andere waarde gevonden", unchecked: "nog niet gecontroleerd" },
  checked: (d) => `Laatst gecontroleerd ${d}. DNS-wijzigingen kunnen een paar minuten duren.`,
  copyValue: "Waarde kopiëren",
  copyName: "Naam kopiëren",
};
