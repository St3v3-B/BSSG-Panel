/** English texts for automatic domain activation (badges and status lines on domains, mail domains and DNS zones). */
const inMinutes = (min: number) => (min <= 1 ? "within a minute" : min < 60 ? `in about ${min} minutes` : `in about ${Math.round(min / 60)} ${Math.round(min / 60) === 1 ? "hour" : "hours"}`);

export const activationEn = {
  pending: "Not active yet, waiting for DNS",
  pendingShort: "Waiting for DNS",
  expired: "Not active, automatic check stopped",
  active: "Active",
  issuing: "Requesting certificate",
  auto: "We check automatically: as soon as the DNS is right, the domain becomes active by itself. You do not have to press anything.",
  autoShort: "We check automatically.",
  lastCheck: (d: string) => `Last checked ${d}.`,
  neverChecked: "Not checked yet.",
  nextCheck: (min: number) => `Next check ${inMinutes(min)}.`,
  expiresAt: (d: string) => `Automatic checks stop on ${d}.`,
  expiredText: "We checked for 14 days without finding the record. Set the record and click Check now to start checking again.",
  needed: "What needs to be in the DNS:",
  pointWeb: (ip: string) => `and an A record for the host name to ${ip} (or a CNAME to the address of the node).`,
  pointWebGeneric: "and an A/AAAA record (or CNAME) for the host name that points to the server; see the records below.",
  zoneOldProvider: "Put the record at your current DNS provider (where the domain is now). Only switch the name servers after the zone is active.",
  manage: "Manage domains",
  pendingDomains: (n: number) => (n === 1 ? "1 domain not active yet" : `${n} domains not active yet`),
  addedWaiting: (host: string) => `${host} has been added. We check automatically and activate it as soon as the DNS is right.`,
};
