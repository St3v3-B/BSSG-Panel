// join.sh: begrensd wachten met de diagnose van het panel (GET /api/join/checks?format=text) in plaats van stil wachten.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const SRC = join(__dirname, "../../../deploy/join/join.sh");

let panel: Server;
let url = "";
const calls: string[] = [];
let answer = "FAIL dns: node2.panel.test points to 198.51.100.9, but must point to 203.0.113.20.\nOK http: fine\n";

beforeAll(async () => {
  panel = createServer((req, res) => {
    calls.push(`${req.url} ${req.headers.authorization ?? ""}`);
    if (req.headers.authorization !== `Bearer ${"t".repeat(40)}`) return res.writeHead(401).end();
    res.writeHead(200, { "content-type": "text/plain" }).end(answer);
  });
  await new Promise<void>((r) => panel.listen(0, "127.0.0.1", () => r()));
  url = `http://127.0.0.1:${(panel.address() as AddressInfo).port}`;
});
afterAll(() => panel.close());

/** De functies tussen "checks from the panel" en "DNS" uit join.sh, met eenvoudige stubs voor log/warn/pg_wait. */
function script(body: string): string {
  const src = readFileSync(SRC, "utf8");
  const start = src.indexOf("# ------------------------------------------------------------------ checks from the panel");
  const end = src.indexOf("# ------------------------------------------------------------------ DNS");
  expect(start).toBeGreaterThan(0);
  const dir = mkdtempSync(join(tmpdir(), "join-diag-"));
  const f = join(dir, "t.sh");
  writeFileSync(
    f,
    [
      "set -u",
      "pg__now() { printf '%(%s)T' -1; }",
      'log() { echo "LOG $*"; }',
      'warn() { echo "WARN $*"; }',
      'pg_wait() { local label="$1" max="$2" t0; shift 2; t0="$(pg__now)"; while :; do "$@" && return 0; [ $(($(pg__now) - t0)) -lt "$max" ] || return 1; sleep 0.2; done; }',
      "PG_CURL=(curl)",
      `PANEL_URL='${url}'`,
      `TOKEN='${"t".repeat(40)}'`,
      "NODE_DOMAIN=node2.panel.test",
      src.slice(start, end),
      body,
    ].join("\n"),
  );
  return f;
}

describe("join.sh wait_diag", () => {
  it("geeft op na de limiet en toont de diagnose van het panel (WARN/FAIL als waarschuwing), één keer per wijziging", async () => {
    calls.length = 0;
    const f = script('JOIN_DIAG_EVERY=1; DIAG_EVERY=1\nif wait_diag "wachten" 3 dns false; then echo RESULT=ok; else echo RESULT=timeout; fi');
    const t0 = Date.now();
    const { stdout } = await run("bash", [f], { timeout: 20_000 });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(stdout).toContain("RESULT=timeout");
    expect(stdout).toContain("WARN dns: node2.panel.test points to 198.51.100.9, but must point to 203.0.113.20.");
    expect(stdout).toContain("LOG http: fine");
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((c) => c.startsWith("/api/join/checks?format=text&only=dns "))).toBe(true);
    // Zelfde antwoord tussendoor niet steeds opnieuw; aan het eind wel nog één keer.
    expect(stdout.split("WARN dns:").length - 1).toBe(2);
  });

  it("stopt meteen als de voorwaarde klopt, zonder het panel te vragen", async () => {
    calls.length = 0;
    const f = script('if wait_diag "wachten" 30 "" true; then echo RESULT=ok; fi');
    const { stdout } = await run("bash", [f], { timeout: 10_000 });
    expect(stdout.trim()).toBe("RESULT=ok");
    expect(calls).toEqual([]);
  });

  it("panel onbereikbaar: gewoon doorwachten tot de limiet, zonder fout", async () => {
    const f = script(`PANEL_URL=http://127.0.0.1:1\nDIAG_EVERY=1\nwait_diag "wachten" 2 "" false || echo RESULT=timeout`);
    const { stdout } = await run("bash", [f], { timeout: 20_000 });
    expect(stdout.trim()).toBe("RESULT=timeout");
  });
});
