"use client";
import { GraduationCap } from "lucide-react";
import type { TourId } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { startTour } from "@/app/_components/onboarding/tour";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

/** Accountpagina: de rondleiding opnieuw starten (Panel, en voor admins ook Beheer). */
export function TourRestartCard({ admin }: { admin: boolean }) {
  const t = useT().onb.tour;
  const tours = trpc.account.tours.useQuery(undefined, { retry: false });
  const seen = (tour: TourId) => tours.data?.find((p) => p.tour === tour);
  const line = (tour: TourId) => {
    const p = seen(tour);
    return p ? t.seen(formatDate(p.updatedAt)) : t.never;
  };
  return (
    <Card data-testid="tour-restart-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <GraduationCap className="size-5 text-muted-foreground" aria-hidden /> {t.restartTitle}
        </CardTitle>
        <CardDescription>{t.restartText}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-3">
        <div className="space-y-1">
          <Button onClick={() => startTour("user")} data-testid="tour-restart">
            {admin ? t.restartUser : t.restart}
          </Button>
          <p className="text-xs text-muted-foreground">{line("user")}</p>
        </div>
        {admin && (
          <div className="space-y-1">
            <Button variant="outline" onClick={() => startTour("admin")} data-testid="tour-restart-admin">
              {t.restartAdmin}
            </Button>
            <p className="text-xs text-muted-foreground">{line("admin")}</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
