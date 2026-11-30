/** English texts: mail domain from a domain the user already has (docs/mail.md, "Domain from your own DNS"). */
export const mailFromDnsEn = {
  title: "Your domains",
  text: "Pick a domain you already have in the panel. One click adds it.",
  adminText: "Domains in the panel without mail. Pick one to fill in the domain.",
  orManual: "Or type another domain",
  badge: {
    ownDns: "Own DNS: records are set for you",
    verified: "Already verified",
    manual: "Set records yourself",
  },
  source: { zone: "DNS zone", zone_shared: "Shared zone", web: "Website", mail: "Subdomain of your mail" },
  owner: (name: string) => `Owner: ${name}`,
  full: "You have reached your mail domain limit.",
  conflictBadge: "Existing mail records",
  conflict: {
    title: (d: string) => `${d} already has mail elsewhere`,
    ownDnsText: "These records point to another mail provider. Keep them and mail keeps arriving there; replace them and mail arrives in the panel.",
    otherText: "This domain receives mail at another provider. Mail only arrives here after you change the MX record at your DNS provider.",
    kind: { mx: "MX", spf: "SPF", dmarc: "DMARC" },
    replace: "Replace with the panel's mail records",
    keep: "Add and keep my records",
    add: "Add anyway",
    cancel: "Cancel",
  },
  ready: {
    title: (d: string) => `Mail for ${d} is ready`,
    text: "The panel has set the mail records in your zone (MX, SPF, DKIM, DMARC, MTA-STS, TLS-RPT and autoconfig). The check below turns green once the rest of the internet sees them; then create your mailboxes.",
    conflictText: "Some of your own records still conflict with the panel's mail records. Replace them below or in the DNS zone.",
  },
  replaceNow: "Replace conflicting records",
  zone: {
    enable: "Enable mail for this domain",
    active: "Mail is active",
    hint: "Adds this domain as a mail domain; the panel sets the mail records in this zone.",
  },
};
