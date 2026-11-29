// Apple-configuratieprofiel zonder wachtwoord: /api/mail-autoconfig/mobileconfig?email=… (panel) en
// <MAIL_HOSTNAME>/apple/mail.mobileconfig?email=… (herschreven in server/proxy.ts).
import { handleMobileconfig } from "@/server/mail/autoconfig";

export const dynamic = "force-dynamic";

export function GET(req: Request): Promise<Response> {
  return handleMobileconfig(req);
}
