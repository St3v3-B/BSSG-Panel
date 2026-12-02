/** servers.problems: bekende oorzaken van de laatste crash (zie ../problem-help). */
import { ProblemCode, type Implementation } from "@panel/api";
import { and, desc, eq, gte } from "drizzle-orm";
import { daemonFor } from "../daemon";
import { getDb, schema } from "../db";
import { findProblems, parseProblems } from "../problem-help";
import { liveViews, requireServer } from "../servers-data";

const DAY = 24 * 3600_000;

export const problemServers: Pick<Implementation["servers"], "problems"> = {
  problems: async ({ ctx, input }) => {
    const { bundle } = await requireServer(ctx, input.uuid, "console.read");
    const status = (await liveViews([bundle])).get(bundle.server.uuid)?.status ?? "unknown";
    const [crash] = await getDb()
      .select({ at: schema.activityLog.at, metadata: schema.activityLog.metadata })
      .from(schema.activityLog)
      .where(and(eq(schema.activityLog.serverId, bundle.server.id), eq(schema.activityLog.action, "server.crashed"), gte(schema.activityLog.at, new Date(Date.now() - DAY))))
      .orderBy(desc(schema.activityLog.id))
      .limit(1);
    let problems = parseProblems(crash?.metadata.problems, (c) => ProblemCode.safeParse(c).success);
    // Staat hij uit, dan ook de console zelf: een fout zonder crash (exitcode 0, bv. de EULA) staat alleen daar.
    if (status === "offline" && !problems.length) {
      const logs = await daemonFor(bundle.node).logs(input.uuid, 200).catch(() => null);
      problems = findProblems({ lines: logs?.lines ?? [] });
    }
    return { crashedAt: crash?.at ?? null, exitCode: typeof crash?.metadata.exitCode === "number" ? crash.metadata.exitCode : null, problems };
  },
};
