/** Het Grafana-dashboard (deploy/monitoring) gebruikt alleen metrics die panel en daemon echt uitgeven. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("deploy/monitoring/grafana-dashboard.json", () => {
  it("is geldige JSON met een datasource-variabele en alleen bestaande metrics", () => {
    const raw = read("deploy/monitoring/grafana-dashboard.json");
    const d = JSON.parse(raw) as { uid: string; __inputs: { name: string }[]; panels: unknown[] };
    expect(d.uid).toBe("bssg-panel");
    expect(d.__inputs[0]!.name).toBe("DS_PROMETHEUS");
    expect(d.panels.length).toBeGreaterThan(20);
    const sources = read("apps/web/server/observability/monitoring.ts") + read("apps/web/server/observability/registry.ts") + read("daemon/internal/api/metrics.go") + read("daemon/internal/daemon/daemon.go");
    const used = new Set([...raw.matchAll(/\b(panel_[a-z0-9_]+?)(?:_bucket|_sum|_count)?\b(?=[{\[(\s)])/g)].map((m) => m[1]!));
    expect(used.size).toBeGreaterThan(25);
    const missing = [...used].filter((n) => !sources.includes(`"${n}"`));
    expect(missing).toEqual([]);
  });
});
