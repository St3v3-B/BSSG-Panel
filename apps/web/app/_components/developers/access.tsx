"use client";
/** Tabblad SFTP en SSH: verbindingsgegevens per server (dezelfde kaart als op de serverpagina), SSH en git-deploy. */
import { GitBranch, Settings, SquareTerminal } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { SftpCard } from "@/app/_components/server/sftp-card";
import { useFeatures } from "@/app/_components/setup/use-features";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { useT } from "@/app/_lib/i18n";
import { CodeBlock } from "./code-block";
import type { ApiServer } from "./use-api-context";

/** `ssh -p <poort> <gebruiker>@<host>` met de SFTP-login. */
export const sshCommand = (d: { host: string; port: number; username: string }) => `ssh -p ${d.port} ${d.username}@${d.host}`;

export function DevAccess({ servers }: { servers: ApiServer[] | null }) {
  const t = useT();
  const a = t.devaccess.hub.access;
  const [picked, setPicked] = useState<string | null>(null);
  if (!servers) return <Skeleton className="h-40 rounded-xl" />;
  const current = servers.find((s) => s.server.uuid === picked) ?? servers[0];
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{a.title}</CardTitle>
          <CardDescription>{a.text}</CardDescription>
        </CardHeader>
        <CardContent>
          {!current ? (
            <p className="text-sm text-muted-foreground">{a.noServers}</p>
          ) : (
            <div className="w-full space-y-1 sm:w-80">
              <Label htmlFor="access-server">{a.server}</Label>
              <Select id="access-server" value={current.server.uuid} onChange={(e) => setPicked(e.target.value)} data-testid="access-server">
                {servers.map((s) => (
                  <option key={s.server.uuid} value={s.server.uuid}>
                    {s.server.name} ({s.server.shortId})
                  </option>
                ))}
              </Select>
            </div>
          )}
        </CardContent>
      </Card>
      {current && <ServerAccess key={current.server.uuid} uuid={current.server.uuid} />}
    </div>
  );
}

function ServerAccess({ uuid }: { uuid: string }) {
  const t = useT();
  const a = t.devaccess.hub.access;
  const features = useFeatures();
  const detail = trpc.servers.get.useQuery({ uuid }, { retry: false });
  const s = detail.data;
  const has = (p: string) => !!s?.permissions.includes(p as never);
  const canSftp = has("files.read");
  const canSsh = has("terminal") && has("files.write") && !!s?.terminal.enabled;
  const sftp = trpc.files.sftpDetails.useQuery({ uuid }, { enabled: canSsh, retry: false });
  if (detail.error) return <QueryError error={detail.error} />;
  if (!s) return <Skeleton className="h-40 rounded-xl" />;
  return (
    <div className="space-y-6" data-testid="server-access">
      {canSftp ? <SftpCard uuid={uuid} /> : <p className="text-sm text-muted-foreground">{a.noFiles}</p>}
      <Card data-testid="ssh-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <SquareTerminal className="size-5 text-muted-foreground" aria-hidden /> {a.sshTitle}
          </CardTitle>
          <CardDescription>{canSsh ? a.sshText : a.sshUnavailable}</CardDescription>
        </CardHeader>
        {canSsh && (
          <CardContent className="space-y-3">
            {sftp.data && <CodeBlock testId="ssh-command">{sshCommand(sftp.data)}</CodeBlock>}
            <p className="text-xs text-muted-foreground">{t.devaccess.terminal.sshText}</p>
            <Button asChild size="sm" variant="outline">
              <Link href={`/servers/${uuid}/terminal`}>
                <SquareTerminal /> {a.openTerminal}
              </Link>
            </Button>
          </CardContent>
        )}
      </Card>
      {s.type === "web" && features.gitDeploy && has("deploy.read") && (
        <Card data-testid="deploy-card">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <GitBranch className="size-5 text-muted-foreground" aria-hidden /> {a.deployTitle}
            </CardTitle>
            <CardDescription>{a.deployText}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild size="sm" variant="outline">
              <Link href={`/servers/${uuid}/deploy`}>
                <GitBranch /> {a.openDeploy}
              </Link>
            </Button>
          </CardContent>
        </Card>
      )}
      <Button asChild size="sm" variant="ghost">
        <Link href={`/servers/${uuid}/settings`}>
          <Settings /> {a.settings}
        </Link>
      </Button>
    </div>
  );
}
