// Realtime-kanaal (Server-Sent Events) van het panel naar de browser; zie server/realtime/sse.ts en packages/api/realtime.ts.
import { mockSession } from "@panel/api/mock";
import { eventsResponse } from "@/server/realtime/sse";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  if (process.env.PANEL_MOCK === "1") {
    return eventsResponse(req, { mock: { ctx: { session: mockSession(), ip: "127.0.0.1", userAgent: req.headers.get("user-agent"), resHeaders: new Headers() } } });
  }
  return eventsResponse(req);
}
