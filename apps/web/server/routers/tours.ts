/** Rondleiding bij het eerste gebruik: per gebruiker en per deel (Panel/Beheer) wat hij gezien heeft. */
import type { Implementation, TourProgress } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { forbidApiKey } from "../apikey";
import { getDb, schema } from "../db";
import { isFullAdmin } from "../servers-data";

type Row = typeof schema.userTours.$inferSelect;
const toProgress = (r: Row): TourProgress => ({ tour: r.tour, version: r.version, status: r.status, updatedAt: r.updatedAt });

export const tourAccount: Pick<Implementation["account"], "tours" | "saveTour" | "resetTour"> = {
  tours: async ({ ctx }) => {
    const rows = await getDb().select().from(schema.userTours).where(eq(schema.userTours.userId, ctx.session!.userId)).orderBy(schema.userTours.tour);
    return rows.map(toProgress);
  },

  saveTour: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    if (input.tour === "admin" && !isFullAdmin(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: "NOT_ADMIN" });
    const userId = ctx.session!.userId;
    // Nooit terug naar een lagere versie (twee tabbladen, of een oude client na een update).
    const [row] = await getDb()
      .insert(schema.userTours)
      .values({ userId, tour: input.tour, version: input.version, status: input.status })
      .onConflictDoUpdate({
        target: [schema.userTours.userId, schema.userTours.tour],
        set: { version: sql`greatest(${schema.userTours.version}, excluded.version)`, status: sql`excluded.status`, updatedAt: sql`now()` },
      })
      .returning();
    return toProgress(row!);
  },

  resetTour: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    const own = eq(schema.userTours.userId, ctx.session!.userId);
    await getDb().delete(schema.userTours).where(input.tour ? and(own, eq(schema.userTours.tour, input.tour)) : own);
    return { ok: true as const };
  },
};
