"use client";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

/** Admin, instellingen: CurseForge-API-sleutel (versleuteld bewaard; nooit terug naar de browser). */
export function CurseforgeSettingsCard() {
  const c = useT().mcx.curseforge;
  const utils = trpc.useUtils();
  const q = trpc.admin.settings.curseforge.useQuery();
  const [key, setKey] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const save = trpc.admin.settings.setCurseforge.useMutation({
    onSuccess: (r, v) => {
      utils.admin.settings.curseforge.setData(undefined, r);
      void utils.content.info.invalidate();
      setKey("");
      setMsg(v.apiKey === null ? c.adminRemoved : c.adminSaved);
    },
  });
  if (!q.data) return <Skeleton className="h-36 rounded-xl" />;
  const on = q.data.keySet;
  return (
    <Card data-testid="curseforge-settings">
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <KeyRound className="size-5 text-muted-foreground" /> {c.adminTitle}
          </CardTitle>
          <Badge variant={on ? "success" : "secondary"}>{on ? c.adminKeySet : c.adminKeyNotSet}</Badge>
        </div>
        <CardDescription>{c.adminText}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            setMsg(null);
            if (key.trim()) save.mutate({ apiKey: key.trim() });
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="cf-key">{c.adminKey}</Label>
            <Input id="cf-key" type="password" autoComplete="off" className="font-mono" value={key} onChange={(e) => setKey(e.target.value)} placeholder={on ? "••••••••" : ""} />
          </div>
          {save.error && <p className="text-sm text-destructive" role="alert">{errorText(save.error)}</p>}
          {msg && <p className="text-sm text-success" role="status">{msg}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={key.trim().length < 20 || save.isPending}>
              {save.isPending && <Spinner />} {c.adminSave}
            </Button>
            {on && (
              <Button type="button" variant="outline" disabled={save.isPending} onClick={() => (setMsg(null), save.mutate({ apiKey: null }))}>
                {c.adminRemove}
              </Button>
            )}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
