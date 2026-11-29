"use client";
/** Korte verwijzing op de accountpagina: API-sleutels en ontwikkelaarstoegang staan op /developers. */
import { ArrowRight, KeyRound } from "lucide-react";
import Link from "next/link";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { useT } from "@/app/_lib/i18n";

export function ApiLinkCard() {
  const a = useT().devaccess.hub.account;
  return (
    // id blijft voor oude links naar /account#api-keys
    <Card data-testid="api-link-card" id="api-keys" className="scroll-mt-20">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="size-5 text-muted-foreground" aria-hidden /> {a.title}
        </CardTitle>
        <CardDescription>{a.text}</CardDescription>
      </CardHeader>
      <CardContent>
        <Button asChild size="sm" variant="outline">
          <Link href="/developers#keys" data-testid="api-link">
            {a.open} <ArrowRight />
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}
