"use client";
/** Admin > Instellingen: dezelfde formulieren als de installatiewizard, in kaarten. */
import { Blocks, Mail } from "lucide-react";
import type { ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/app/_components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { useT } from "@/app/_lib/i18n";
import { DiscordForm } from "./discord-form";
import { FeaturesForm } from "./features-form";
import { MailHostForm } from "./mail-host-form";

function SettingsCard({ icon, title, text, badge, children, testId }: { icon: ReactNode; title: string; text: string; badge?: ReactNode; children: ReactNode; testId: string }) {
  return (
    <Card data-testid={testId}>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            {icon} {title}
          </CardTitle>
          {badge}
        </div>
        <CardDescription>{text}</CardDescription>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function DiscordGlyph() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className="size-5 text-muted-foreground">
      <path d="M20.3 4.4A19.8 19.8 0 0 0 15.4 3l-.6 1.2a18.3 18.3 0 0 0-5.5 0L8.6 3a19.7 19.7 0 0 0-4.9 1.4C.5 9 -.3 13.6.1 18.1a19.9 19.9 0 0 0 6 3l1.2-2a13 13 0 0 1-1.9-.9l.4-.3a14.2 14.2 0 0 0 12.1 0l.4.3c-.6.4-1.2.7-1.9.9l1.2 2a19.8 19.8 0 0 0 6-3c.5-5.2-.8-9.7-3.5-13.7ZM8 15.3c-1.2 0-2.2-1.1-2.2-2.4s1-2.4 2.2-2.4 2.2 1.1 2.2 2.4-1 2.4-2.2 2.4Zm8 0c-1.2 0-2.2-1.1-2.2-2.4s1-2.4 2.2-2.4 2.2 1.1 2.2 2.4-1 2.4-2.2 2.4Z" />
    </svg>
  );
}

export function DiscordSettingsCard() {
  const t = useT().setup;
  const q = trpc.admin.settings.discord.useQuery();
  const badge = q.data ? <Badge variant={q.data.clientId && q.data.clientSecretSet ? "success" : "secondary"}>{q.data.clientId && q.data.clientSecretSet ? t.finish.configured : t.finish.notConfigured}</Badge> : null;
  return (
    <SettingsCard testId="discord-settings" icon={<DiscordGlyph />} title={t.settings.discordTitle} text={t.settings.discordText} badge={badge}>
      <DiscordForm />
    </SettingsCard>
  );
}

export function FeaturesSettingsCard() {
  const t = useT().setup.settings;
  return (
    <SettingsCard testId="features-settings" icon={<Blocks className="size-5 text-muted-foreground" />} title={t.featuresTitle} text={t.featuresText}>
      <FeaturesForm mode="settings" />
    </SettingsCard>
  );
}

export function MailHostSettingsCard() {
  const t = useT().setup.settings;
  return (
    <SettingsCard testId="mailhost-settings" icon={<Mail className="size-5 text-muted-foreground" />} title={t.mailHostTitle} text={t.mailHostText}>
      <MailHostForm />
    </SettingsCard>
  );
}
