// Thunderbird-autoconfig (config-v1.1.xml). Bereikt via de herschrijving in server/proxy.ts vanaf
// autoconfig.<domein>/mail/config-v1.1.xml en <MAIL_HOSTNAME>/.well-known/autoconfig/mail/config-v1.1.xml.
import { handleThunderbird } from "@/server/mail/autoconfig";

export const dynamic = "force-dynamic";

export function GET(req: Request): Promise<Response> {
  return handleThunderbird(req);
}
