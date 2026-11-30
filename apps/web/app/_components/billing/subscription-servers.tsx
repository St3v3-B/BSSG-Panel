"use client";
import type { Subscription } from "@panel/api";
import Link from "next/link";
import { partName, SlotStateBadge } from "@/app/_components/billing/common";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

/** Servers van een abonnement: naam (link), status per server en (admin) waarom een server niet geleverd is. */
export function SubscriptionServers({ s, admin }: { s: Subscription; admin: boolean }) {
  const all = useT();
  const bt = all.bundles;
  if (!s.servers.length) return <span className="text-muted-foreground">{bt.noServers}</span>;
  return (
    <ul className="space-y-1" data-testid="subscription-servers">
      {s.servers.map((x) => (
        <li key={x.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" data-testid="subscription-server">
          {x.server ? (
            <Link className="underline-offset-2 hover:underline" href={admin ? `/admin/servers/${x.server.uuid}` : `/servers/${x.server.uuid}`}>
              {x.server.name}
            </Link>
          ) : (
            <span className={x.state === "removed" ? "text-muted-foreground line-through" : ""}>{x.name}</span>
          )}
          <span className="text-xs text-muted-foreground">{partName(bt, x)}</span>
          {x.state !== "delivered" && <SlotStateBadge state={x.state} />}
          {x.server?.suspended && <SlotSuspended />}
          {x.state === "failed" && x.error && admin && <span className="text-xs text-muted-foreground">{errorText({ message: x.error })}</span>}
        </li>
      ))}
    </ul>
  );
}

function SlotSuspended() {
  const t = useT().billing;
  return <span className="text-xs text-muted-foreground">({t.status.suspended})</span>;
}
