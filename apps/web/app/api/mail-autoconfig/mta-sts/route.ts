// MTA-STS-policy (RFC 8461). Bereikt via de herschrijving in server/proxy.ts vanaf
// https://mta-sts.<domein>/.well-known/mta-sts.txt (route van de daemon, zie server/mail/autoconfig.ts).
import { handleMtaSts } from "@/server/mail/mta-sts";

export const dynamic = "force-dynamic";

export function GET(req: Request): Promise<Response> {
  return handleMtaSts(req);
}
