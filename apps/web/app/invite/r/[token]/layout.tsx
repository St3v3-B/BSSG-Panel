import type { Metadata } from "next";
import type { ReactNode } from "react";

/** Het token staat in het pad: geen Referer naar andere sites, en niet in zoekmachines. */
export const metadata: Metadata = { referrer: "no-referrer", robots: { index: false, follow: false } };

export default function ResourceInviteLayout({ children }: { children: ReactNode }) {
  return children;
}
