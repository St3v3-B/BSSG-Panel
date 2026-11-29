/** English texts for domain ownership verification (domain page). */
export const domainVerifyEn = {
  title: "Prove that this domain is yours",
  text: "Until then the panel requests no certificate and the domain does not point to your site. Add this TXT record at your domain provider and click Check now:",
  hint: "One record on the main domain covers all its subdomains. A record directly on the host name (or a level in between) also works.",
  addHint: (value: string) => `New domains need proof of ownership: a TXT record _bssg-verify.<domain> with the value ${value}. If it is already there, the domain becomes active right away.`,
  checkNow: "Check now",
  force: "Mark as verified (admin)",
  badge: "Not verified",
  status: { ok: "found", missing: "not found yet", wrong: "other value found", unchecked: "not checked yet" },
  checked: (d: string) => `Last checked ${d}. DNS changes can take a few minutes.`,
  copyValue: "Copy value",
  copyName: "Copy name",
};
