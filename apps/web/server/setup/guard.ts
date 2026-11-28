/**
 * Centrale poort vóór elke procedure (om de hele implementatie gewikkeld in server/index.ts):
 * 1. setup-modus: alleen `setup.*` en `auth.*` (een volledige admin mag in `in_progress` alles);
 * 2. functies: procedures van een uitgeschakelde functie → FORBIDDEN `FEATURE_DISABLED: <functie>`.
 * Het toegangsniveau (public/user/admin) controleert de builder al ervoor.
 */
import type { Ctx } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { isFullAdmin } from "../servers-data";
import { featureDisabled, featureOfPath, getFeatures } from "./features";
import { getSetupState } from "./state";

const SETUP_OPEN = ["setup.", "auth."];

export async function guardProcedure(path: string, ctx: Ctx): Promise<void> {
  const state = await getSetupState();
  if (state !== "complete" && !SETUP_OPEN.some((p) => path.startsWith(p)) && !(state === "in_progress" && isFullAdmin(ctx))) {
    throw new TRPCError({ code: "FORBIDDEN", message: "SETUP_REQUIRED" });
  }
  const f = featureOfPath(path);
  if (f && !(await getFeatures())[f]) throw featureDisabled(f);
}

type Tree = { [k: string]: Tree | ((...a: never[]) => unknown) };

/** Wikkelt elke handler in de boom: eerst de poort, dan de handler. */
export function withGuards<T>(tree: T, prefix = ""): T {
  const out: Tree = {};
  for (const [k, v] of Object.entries(tree as unknown as Tree)) {
    const path = `${prefix}${k}`;
    if (typeof v === "function") {
      const fn = v as (o: { input: unknown; ctx: Ctx }) => unknown;
      out[k] = (async (o: { input: unknown; ctx: Ctx }) => {
        await guardProcedure(path, o.ctx);
        return fn(o);
      }) as never;
    } else out[k] = withGuards(v, `${path}.`) as Tree;
  }
  return out as unknown as T;
}
