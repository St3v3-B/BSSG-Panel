/** admin.settings.curseforge / setCurseforge: de CurseForge-API-sleutel (versleuteld in de setting `curseforge`). */
import type { Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { logActivity } from "./activity";
import { encrypt } from "./lib/crypto";
import { CF_GAME_ID, CURSEFORGE_SETTING, cfApi, getCurseforgeKey } from "./lib/curseforge";
import { ExternalError } from "./lib/http";
import { deleteSettings, writeSetting } from "./setup/store";

type S = Implementation["admin"]["settings"];

export const curseforgeSettings: Pick<S, "curseforge" | "setCurseforge"> = {
  curseforge: async () => ({ keySet: !!(await getCurseforgeKey()) }),

  setCurseforge: async ({ input, ctx }) => {
    if (input.apiKey === null) {
      await deleteSettings([CURSEFORGE_SETTING]);
    } else {
      // Eerst bij CurseForge proberen: een verkeerde sleutel wordt niet opgeslagen.
      try {
        await cfApi(`/games/${CF_GAME_ID}`, { key: input.apiKey });
      } catch (e) {
        if (e instanceof TRPCError && e.message === "CURSEFORGE_KEY_INVALID") throw new TRPCError({ code: "BAD_REQUEST", message: "CURSEFORGE_KEY_INVALID" });
        if (e instanceof ExternalError) throw new TRPCError({ code: "BAD_GATEWAY", message: `CURSEFORGE_UNREACHABLE: ${e.message}` });
        throw e;
      }
      await writeSetting(CURSEFORGE_SETTING, { api_key_enc: encrypt(input.apiKey) });
    }
    await logActivity({ action: "admin.settings.curseforge", userId: ctx.session!.userId, metadata: { keySet: input.apiKey !== null }, ip: ctx.ip, ctx });
    return { keySet: input.apiKey !== null };
  },
};
