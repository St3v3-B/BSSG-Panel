/**
 * Probleemhulp: herkent bekende oorzaken in de console van een server die stopte. Alleen vaste regels, niets verlaat het
 * panel. Een uitkomst is een code (de UI vertaalt hem) met hooguit een korte, uit de log gehaalde naam.
 */
import type { ProblemCode, ServerProblem } from "@panel/api";

export interface ProblemInput {
  lines: string[];
  oom?: boolean;
  exitCode?: number | null;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** Volgorde = belangrijkste oorzaak eerst. Groep 1 (als die er is) is het detail. */
const RULES: Array<[ProblemCode, RegExp]> = [
  ["eula", /You need to agree to the EULA in order to run the server/i],
  ["disk_full", /No space left on device|Disk quota exceeded|\bENOSPC\b/i],
  ["out_of_memory", /java\.lang\.OutOfMemoryError|JavaScript heap out of memory|Allowed memory size of \d+ bytes exhausted|Could not reserve enough space for .*object heap/i],
  ["java_version", /UnsupportedClassVersionError|has been compiled by a more recent version of the Java Runtime|requires running the server with Java \d+/i],
  ["port_in_use", /FAILED TO BIND TO PORT|Address already in use|\bEADDRINUSE\b/i],
  ["missing_jar", /Unable to access jarfile (\S+)|Invalid or corrupt jarfile (\S+)/i],
  ["missing_dependency", /Unknown\/missing dependency plugins: \[([^\]]+)\]|UnknownDependencyException: (\S+)|(?:Mod|mod) '[^']+' \([^)]+\) [\d.+\w-]* ?requires .*? of (?:mod )?([\w' -]{1,40}), which is missing/],
  ["mod_conflict", /Incompatible mods? (?:found|set)|Mod resolution (?:encountered an incompatible mod set|failed)|DuplicateModsFoundException/i],
  ["plugin_error", /Could not load '?(?:plugins\/)?([^'\s]+\.jar)'?|Error occurred while enabling (\S+)/i],
  ["world_damaged", /Failed to load level|RegionFile.*(?:corrupt|truncated)|(?:level\.dat|session\.lock).*(?:corrupt|locked)/i],
  ["node_module", /Cannot find module '([^']+)'/],
  ["database", /SQLSTATE\[HY000\]|Access denied for user|ER_ACCESS_DENIED_ERROR|Error establishing a database connection|Communications link failure/i],
  ["config_error", /nginx: \[emerg\]|YAMLException|InvalidConfigurationException|Parse error: syntax error/i],
  ["permission", /\bEACCES\b|Permission denied|AccessDeniedException/i],
  ["hang", /A single server tick took [\d.]+ seconds|Considering it to be crashed/i],
];
const MAX = 3;

export function findProblems(i: ProblemInput): ServerProblem[] {
  const lines = i.lines.slice(-500).map((l) => l.slice(0, 2000).replace(ANSI, ""));
  const out: ServerProblem[] = [];
  if (i.oom) out.push({ code: "memory_limit", detail: null });
  for (const [code, re] of RULES) {
    if (out.length >= MAX) break;
    for (let n = lines.length - 1; n >= 0; n--) {
      const m = re.exec(lines[n]!);
      if (!m) continue;
      out.push({ code, detail: m.slice(1).find(Boolean)?.trim().slice(0, 80) ?? null });
      break;
    }
  }
  return out;
}

/** Uit activity_log.metadata (kan van een oudere versie zijn). */
export function parseProblems(v: unknown, valid: (c: string) => boolean): ServerProblem[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((p: { code?: unknown; detail?: unknown }) =>
    typeof p?.code === "string" && valid(p.code) ? [{ code: p.code as ProblemCode, detail: typeof p.detail === "string" ? p.detail.slice(0, 80) : null }] : [],
  ).slice(0, MAX);
}
