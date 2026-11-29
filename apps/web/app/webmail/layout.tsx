import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { WEBMAIL_THEME_SCRIPT } from "@/app/_components/webmail/theme";
import { WebmailTRPCProvider } from "@/app/_components/webmail/trpc";

// Eigen layout voor de webmail (mail-domein): geen panel-navigatie, eigen manifest en thema.
export const metadata: Metadata = {
  title: "Mail",
  applicationName: "Mail",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Mail", statusBarStyle: "black-translucent" },
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#0f0e1a" },
    { media: "(prefers-color-scheme: light)", color: "#f6f5fb" },
  ],
};

export default async function WebmailLayout({ children }: { children: ReactNode }) {
  // Nonce van dit request (proxy.ts, CSP zonder 'unsafe-inline' voor scripts).
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <>
      {/* Thema van de webmail (systeem/licht/donker) vóór de eerste paint; overschrijft dat van het panel. */}
      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: WEBMAIL_THEME_SCRIPT }} />
      <WebmailTRPCProvider>{children}</WebmailTRPCProvider>
    </>
  );
}
