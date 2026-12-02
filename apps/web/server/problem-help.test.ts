import { ProblemCode } from "@panel/api";
import { describe, expect, it } from "vitest";
import { findProblems, parseProblems } from "./problem-help";

const codes = (...lines: string[]) => findProblems({ lines }).map((p) => p.code);

describe("findProblems", () => {
  it.each([
    ["eula", "[12:00:01 INFO]: You need to agree to the EULA in order to run the server. Go to eula.txt for more info."],
    ["disk_full", "java.io.IOException: No space left on device"],
    ["out_of_memory", "java.lang.OutOfMemoryError: Java heap space"],
    ["out_of_memory", "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"],
    ["java_version", "java.lang.UnsupportedClassVersionError: Main has been compiled by a more recent version of the Java Runtime"],
    ["java_version", "Minecraft 26.1 and newer requires running the server with Java 25 or above. For information on how to update Java, see https://docs.papermc.io/misc/java-install"],
    ["port_in_use", "[ERROR]: **** FAILED TO BIND TO PORT!"],
    ["port_in_use", "Error: listen EADDRINUSE: address already in use :::3000"],
    ["missing_jar", "Error: Unable to access jarfile server.jar"],
    ["missing_dependency", "org.bukkit.plugin.UnknownDependencyException: Vault"],
    ["mod_conflict", "Incompatible mods found!"],
    ["plugin_error", "Could not load 'plugins/Foo.jar' in folder 'plugins'"],
    ["world_damaged", "Failed to load level MyWorld"],
    ["node_module", "Error: Cannot find module 'discord.js'"],
    ["database", "SQLSTATE[HY000] [2002] Connection refused"],
    ["config_error", "nginx: [emerg] unknown directive in /home/container/nginx/x.conf:1"],
    ["permission", "Error: EACCES: permission denied, open '/x'"],
    ["hang", "A single server tick took 60.00 seconds (should be max 0.05)"],
  ])("%s: %s", (code, line) => expect(codes("Starting", line, "bye")).toContain(code));

  it("details, kleurcodes, oom eerst, hooguit drie, niets bij een gewone log", () => {
    expect(findProblems({ lines: ["\u001b[31mError: Unable to access jarfile paper.jar\u001b[0m"] })).toEqual([{ code: "missing_jar", detail: "paper.jar" }]);
    expect(findProblems({ lines: ["java.lang.OutOfMemoryError"], oom: true }).map((p) => p.code)).toEqual(["memory_limit", "out_of_memory"]);
    expect(codes("No space left on device", "EADDRINUSE", "Cannot find module 'x'", "EACCES")).toHaveLength(3);
    expect(codes("[INFO]: Done (3.2s)! For help, type help", "Steve joined the game")).toEqual([]);
    expect(findProblems({ lines: ["Cannot find module '" + "x".repeat(500) + "'"] })[0]!.detail).toHaveLength(80);
  });
  it("blijft snel op kwaadaardige regels", () => {
    const t = Date.now();
    findProblems({ lines: Array.from({ length: 500 }, () => "Mod '" + "a' (".repeat(400)) });
    findProblems({ lines: Array.from({ length: 500 }, () => "Mod 'x' (y) " + "1".repeat(1900)) });
    findProblems({ lines: Array.from({ length: 500 }, () => "RegionFile level.dat ".repeat(90)) });
    expect(Date.now() - t).toBeLessThan(3000);
  });
  it("parseProblems negeert onbekende of kapotte metadata", () => {
    const ok = (c: string) => ProblemCode.safeParse(c).success;
    expect(parseProblems([{ code: "eula", detail: 3 }, { code: "nope" }, null, "x"], ok)).toEqual([{ code: "eula", detail: null }]);
    expect(parseProblems(undefined, ok)).toEqual([]);
  });
});
