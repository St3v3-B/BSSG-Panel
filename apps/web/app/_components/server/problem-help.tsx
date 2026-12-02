"use client";
/** Probleemhulp op de serverpagina: herkende oorzaken van de laatste crash, met stappen. */
import { useEffect } from "react";
import { LifeBuoy } from "lucide-react";
import type { ServerProblems, ServerStatus } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

export function ProblemHelpView({ data }: { data: ServerProblems }) {
  const t = useT().problemHelp;
  if (!data.problems.length && !data.crashedAt) return null;
  return (
    <Alert variant="warning" data-testid="problem-help">
      <LifeBuoy />
      <div className="min-w-0 space-y-2">
        <AlertTitle>{data.crashedAt ? t.crashed(formatDate(data.crashedAt), data.exitCode) : t.stopped}</AlertTitle>
        <AlertDescription className="space-y-2">
          {data.problems.length === 0 && <p>{t.unknown}</p>}
          {data.problems.map((p) => (
            <div key={p.code} data-testid={`problem-${p.code}`}>
              <p className="font-medium">
                {t.causes[p.code].title}
                {p.detail && (
                  <>
                    {" "}
                    <code className="break-all font-mono text-[13px]">{p.detail}</code>
                  </>
                )}
              </p>
              <p>{t.causes[p.code].fix}</p>
            </div>
          ))}
        </AlertDescription>
      </div>
    </Alert>
  );
}

export function ProblemHelpCard({ uuid, status }: { uuid: string; status: ServerStatus }) {
  const q = trpc.servers.problems.useQuery({ uuid }, { refetchOnWindowFocus: false });
  const { refetch } = q;
  // Opnieuw kijken als de server stopt; even wachten op de crashmelding van de daemon.
  useEffect(() => {
    if (status !== "offline") return;
    const id = setTimeout(() => void refetch(), 2500);
    return () => clearTimeout(id);
  }, [status, refetch]);
  // Draait hij weer, dan alleen nog een herkende oorzaak tonen.
  if (!q.data || (status !== "offline" && !q.data.problems.length)) return null;
  return <ProblemHelpView data={q.data} />;
}
