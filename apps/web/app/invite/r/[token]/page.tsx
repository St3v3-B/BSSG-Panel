"use client";
import { useParams } from "next/navigation";
import { BrandMark } from "@/app/_components/branding";
import { LocaleSwitcher } from "@/app/_components/locale-switcher";
import { ResourceInviteAccept } from "@/app/_components/sharing/invite-accept";
import { ThemeToggle } from "@/app/_components/theme";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

/** Uitnodiging voor een server of DNS-zone (/invite/r/<token>): werkt met en zonder sessie (de proxy laat /invite/ door). */
export default function ResourceInvitePage() {
  const { token } = useParams<{ token: string }>();
  useDocumentTitle(useT().sharing.accept.docTitle);
  return (
    <div className="relative grid min-h-dvh place-items-center p-4">
      <div className="absolute right-4 top-[max(1rem,env(safe-area-inset-top))] z-10 flex items-center gap-2">
        <ThemeToggle />
        <LocaleSwitcher />
      </div>
      <div className="w-full max-w-md space-y-6 pt-12 sm:pt-0">
        <BrandMark size="lg" stacked className="justify-center" />
        <ResourceInviteAccept token={token ?? ""} />
      </div>
    </div>
  );
}
