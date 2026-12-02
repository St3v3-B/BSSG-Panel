/** Een los egg-bestand (export van Pterodactyl PTDL_v1/v2 of Pelican PLCN_v1 t/m v3, JSON of YAML) inlezen. */
import { parse } from "yaml";
import { eggToTemplateYaml } from "./mapping";
import { eggOf } from "./source";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

export function convertEggFile(text: string): { yaml: string; errors: string[]; notes: string[] } | null {
  let raw: unknown;
  try {
    raw = parse(text.replace(/^\uFEFF/, ""), { logLevel: "silent" });
  } catch {
    return null;
  }
  if (!isObj(raw) || typeof raw.name !== "string" || !isObj(raw.scripts) || !(typeof raw.startup === "string" || isObj(raw.startup_commands))) return null;
  const inst = isObj(raw.scripts.installation) ? raw.scripts.installation : {};
  // PTDL_v1: `images` (lijst) of `image`.
  const images = isObj(raw.docker_images) ? raw.docker_images : Array.isArray(raw.images) ? { ...raw.images } : {};
  const egg = eggOf(
    {
      ...raw,
      docker_images: images,
      docker_image: raw.image,
      script: { install: inst.script, container: inst.container, entry: inst.entrypoint },
      // Zelfde vorm als de API.
      relationships: { variables: { data: (Array.isArray(raw.variables) ? raw.variables : []).filter(isObj).map((v) => ({ attributes: v })) } },
    },
    null,
  );
  const version = isObj(raw.meta) && typeof raw.meta.version === "string" ? raw.meta.version : "";
  return eggToTemplateYaml(egg, version.startsWith("PLCN") ? "pelican" : "pterodactyl");
}
