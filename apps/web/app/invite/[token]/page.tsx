"use client";
import { useParams } from "next/navigation";
import { InviteAccept } from "@/app/_components/admin/invite-accept";
import { BrandMark } from "@/app/_components/branding";
import { LocaleSwitcher } from "@/app/_components/locale-switcher";
import { ThemeToggle } from "@/app/_components/theme";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

/** Uitnodigingslink (/invite/<token>): werkt zonder sessie; de proxy en de setup-modus laten hem door. */
export default function InvitePage() {
  const { token } = useParams<{ token: string }>();
  useDocumentTitle(useT().accounts.invite.docTitle);
  return (
    <div className="relative grid min-h-dvh place-items-center p-4">
      <div className="absolute right-4 top-[max(1rem,env(safe-area-inset-top))] z-10 flex items-center gap-2">
        <ThemeToggle />
        <LocaleSwitcher />
      </div>
      <div className="w-full max-w-md space-y-6 pt-12 sm:pt-0">
        <BrandMark size="lg" stacked className="justify-center" />
        <InviteAccept token={token ?? ""} />
      </div>
    </div>
  );
}
