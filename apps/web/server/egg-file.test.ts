import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTemplate } from "@panel/api";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { convertEggFile } from "./importer/egg-file";
import { convertStartup } from "./importer/mapping";

const egg = {
  meta: { version: "PTDL_v2" },
  name: "Test\nslug: evil",
  description: "d",
  docker_images: { "Java 21": "ghcr.io/example/java:21" },
  startup: "java -jar {{SERVER_JARFILE}} --port {{server.build.default.port}}",
  config: {
    files: JSON.stringify({ "server.properties": { parser: "properties", find: { "server-port": "{{server.allocations.default.port}}", motd: "{{server.environment.MOTD}}" } }, "a.ini": { parser: "ini", find: { x: "1" } } }),
    startup: JSON.stringify({ done: ")! For help, " }),
    stop: "stop",
  },
  scripts: { installation: { script: "cd /mnt/server\n[[ -f x ]] || touch x", container: "ghcr.io/example/installers:debian", entrypoint: "bash" } },
  variables: [
    { name: "Jar", env_variable: "SERVER_JARFILE", default_value: "server.jar", user_editable: true, rules: "required|regex:/^([\\w\\d._-]+)(\\.jar)$/" },
    { name: "Motd", env_variable: "MOTD", default_value: "hoi", user_editable: true, rules: ["required", "in:a,b"] },
    { name: "Bad", env_variable: "BAD", default_value: "", user_editable: false, rules: "regex:/(?i)(?<x/" },
  ],
};

describe("convertEggFile", () => {
  it("JSON en YAML geven dezelfde geldige template", () => {
    const r = convertEggFile(JSON.stringify(egg))!;
    expect(r.errors).toEqual([]);
    expect(convertEggFile(stringify(egg))!.yaml).toBe(r.yaml);
    const p = parseTemplate(r.yaml);
    if (!p.ok) throw new Error(p.errors.join());
    expect(p.spec.slug).toBe("egg-test-slug-evil");
    expect(p.spec.startup).toBe("java -jar ${SERVER_JARFILE} --port ${SERVER_PORT}");
    expect(p.spec.config_files).toEqual([{ path: "server.properties", format: "properties", set: { "server-port": "{{SERVER_PORT}}", motd: "{{MOTD}}" } }]);
    expect(p.spec.variables.map((v) => [v.key, v.pattern])).toEqual([["SERVER_JARFILE", "^([\\w\\d._-]+)(\\.jar)$"], ["MOTD", undefined], ["BAD", undefined]]);
    expect(p.spec.ready_pattern).toBe("\\)! For help, ");
    expect(p.spec.install.script).toContain("cd /home/container");
    expect(r.notes.join("\n")).toMatch(/a\.ini \(parser ini\)/);
  });
  it("geen egg of kapot: null", () => {
    for (const t of ["", "x", "[]", "{", "null", JSON.stringify({ name: "x" }), "a: &a [*a]"]) expect(convertEggFile(t)).toBeNull();
  });
  it("startcommando: waarden als shellvariabele, bash-syntaxis via bash", () => {
    const { startup, bash } = convertStartup("[[ \"{{A}}\" == 'x y' ]] && echo ja || echo nee");
    expect(bash).toBe(true);
    const run = (A: string) => execFileSync("/bin/sh", ["-c", startup], { env: { ...process.env, A } }).toString().trim();
    expect(run("x y")).toBe("ja");
    expect(run('"; echo gehackt; "')).toBe("nee");
  });
  // Echte eggs: EGGS_DIR=<map> pnpm --filter @panel/web vitest run server/egg-file
  it.skipIf(!process.env.EGGS_DIR)("echte eggs", () => {
    const bad: string[] = [], stats: Record<string, number> = { total: 0, shell: 0, ini: 0 };
    for (const f of readdirSync(process.env.EGGS_DIR!, { recursive: true }) as string[]) {
      if (!/egg-[^/]*\.(json|ya?ml)$/.test(f) || f.includes(".github")) continue;
      stats.total!++;
      let r: ReturnType<typeof convertEggFile>;
      try {
        r = convertEggFile(readFileSync(join(process.env.EGGS_DIR!, f), "utf8"));
      } catch (e) {
        bad.push(`${f}: gooit ${e}`);
        continue;
      }
      if (!r || r.errors.length) { bad.push(`${f}: ${r ? r.errors.join("; ") : "geen egg"}`); continue; }
      if (r.notes.some((n) => /config file/.test(n))) stats.ini!++;
      const p = parseTemplate(r.yaml);
      if (p.ok) try { execFileSync("/bin/sh", ["-n", "-c", p.spec.startup], { stdio: "pipe" }); } catch (e) { stats.shell!++; bad.push(`${f}: sh ${String((e as { stderr?: Buffer }).stderr).slice(0, 120)}`); }
    }
    process.stdout.write(`${JSON.stringify(stats)}\n${bad.join("\n")}\n`);
  }, 120_000);
});
