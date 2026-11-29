import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { broadcastCommand, countdownText, countdownTick, formatDuration } from "./countdown";
import { getDb, schema } from "./db";
import { tick } from "./scheduler";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const tpl = (n: string) => readFileSync(join(__dirname, "../../../templates/game", n), "utf8");
const h = useHarness({ templates: { "game/paper.yaml": tpl("paper.yaml"), "game/velocity.yaml": tpl("velocity.yaml") } });
const limits = { cpuPct: 100, ramMb: 1024, swapMb: 0, diskMb: 1024 };

let admin: TestUser, alice: TestUser, bob: TestUser, sub: TestUser;
let paper = "", other = "";
const create = async (name: string, owner: TestUser, slug: string, port: number) => {
  const a = await h.allocation(port);
  return (await admin.api.admin.servers.create({ name, ownerId: owner.id, nodeId: h.localNodeId, templateId: await h.templateId(slug), limits, allocationIds: [a], variables: {}, startOnInstall: false })).uuid;
};
const cmds = (uuid: string) => h.daemon.commands.get(uuid) ?? [];
const said = (uuid: string) => cmds(uuid).map((c) => (JSON.parse(c.replace(/^tellraw @a /, "")) as { text: string }).text);
const powers = (uuid: string) => h.daemon.requests.filter((r) => r.method === "POST" && r.path === `/api/servers/${uuid}/power`).map((r) => (r.body as { action: string }).action);
const online = (uuid: string) => (h.daemon.servers.get(uuid)!.state = "online");
const cfg = (o: Partial<{ warnings: number[]; message: string | null; language: "nl" | "en"; onlyWithPlayers: boolean }> = {}) => ({ warnings: [600, 60, 10], message: null, language: "nl" as const, onlyWithPlayers: true, ...o });

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "290000000000000041", name: "alice" });
  bob = await h.user({ discordId: "290000000000000042", name: "bob" });
  sub = await h.user({ discordId: "290000000000000043", name: "sub" });
  paper = await create("Paper", alice, "paper", 34500);
  other = await create("Spel", alice, "testgame", 34501);
  await alice.api.subusers.invite({ uuid: paper, who: sub.discordId, permissions: ["console.read"] });
}, 180_000);

beforeEach(async () => {
  await getDb().delete(schema.restartCountdowns);
  h.daemon.commands.clear();
  h.daemon.requests.length = 0;
  h.daemon.players = { online: 2, max: 20, version: "Paper 1.21.5" };
  online(paper);
});

describe("teksten", () => {
  it("tijd en standaardtekst in NL en EN, eigen tekst met {time}", () => {
    expect(formatDuration(600, "nl")).toBe("10 minuten");
    expect(formatDuration(60, "nl")).toBe("1 minuut");
    expect(formatDuration(1, "en")).toBe("1 second");
    expect(formatDuration(90, "en")).toBe("90 seconds");
    expect(countdownText({ message: null, language: "nl" }, 300)).toBe("De server herstart over 5 minuten.");
    expect(countdownText({ message: null, language: "en" }, 10)).toBe("The server restarts in 10 seconds.");
    expect(countdownText({ message: "Herstart: {time}!", language: "nl" }, 60)).toBe("Herstart: 1 minuut!");
    expect(countdownText({ message: "Zonder tijd", language: "en" }, 60)).toBe("Zonder tijd (1 minute)");
    // JSON-escape: aanhalingstekens kunnen het commando niet breken.
    expect(broadcastCommand('a"b}')).toBe('tellraw @a {"text":"a\\"b}","color":"gold"}');
  });
});

describe("restarts.*", () => {
  it("aftellen: waarschuwingen op tijd, oude overgeslagen, daarna herstart", async () => {
    const st = (await alice.api.restarts.start({ uuid: paper, countdown: cfg({ warnings: [10, 600, 300, 60] }) }))!;
    expect(st.warnings).toEqual([600, 300, 60, 10]);
    const at = st.restartAt.getTime();
    expect(at - Date.now()).toBeGreaterThan(590_000);
    expect(said(paper)).toEqual(["De server herstart over 10 minuten."]);
    expect(await alice.api.restarts.status({ uuid: paper })).toMatchObject({ nextWarningAt: new Date(at - 300_000) });
    // 5 en 1 minuut vóór vallen samen in één tik: alleen de laatste.
    await countdownTick(new Date(at - 55_000));
    expect(said(paper)).toEqual(["De server herstart over 10 minuten.", "De server herstart over 1 minuut."]);
    await countdownTick(new Date(at - 9_000));
    await countdownTick(new Date(at - 8_000)); // al gestuurd: niet nog eens
    expect(said(paper).at(-1)).toBe("De server herstart over 10 seconden.");
    expect(said(paper)).toHaveLength(3);
    expect(powers(paper)).toEqual([]);
    await countdownTick(new Date(at + 100));
    expect(said(paper).at(-1)).toBe("De server herstart nu.");
    expect(powers(paper)).toEqual(["restart"]);
    expect(await alice.api.restarts.status({ uuid: paper })).toBeNull();
    await countdownTick(new Date(at + 20_000));
    expect(powers(paper)).toEqual(["restart"]);
  });

  it("eigen Engelse tekst; tweede aftelling → CONFLICT; annuleren meldt het aan de spelers", async () => {
    await alice.api.restarts.start({ uuid: paper, countdown: cfg({ language: "en", message: "Restart in {time}, hold on!" }) });
    expect(said(paper)).toEqual(["Restart in 10 minutes, hold on!"]);
    await expect(alice.api.restarts.start({ uuid: paper, countdown: cfg() })).rejects.toMatchObject({ code: "CONFLICT", message: "COUNTDOWN_RUNNING" });
    expect(await alice.api.restarts.cancel({ uuid: paper })).toEqual({ ok: true });
    expect(said(paper).at(-1)).toBe("The scheduled restart has been cancelled.");
    expect(await alice.api.restarts.status({ uuid: paper })).toBeNull();
    await expect(alice.api.restarts.cancel({ uuid: paper })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(powers(paper)).toEqual([]);
  });

  it("niemand online (onlyWithPlayers) of server uit: meteen herstarten", async () => {
    h.daemon.players = { online: 0, max: 20, version: "Paper" };
    expect(await alice.api.restarts.start({ uuid: paper, countdown: cfg() })).toBeNull();
    expect(powers(paper)).toEqual(["restart"]);
    expect(cmds(paper)).toEqual([]);
    // Zonder onlyWithPlayers wordt wel afgeteld.
    online(paper);
    expect(await alice.api.restarts.start({ uuid: paper, countdown: cfg({ onlyWithPlayers: false }) })).not.toBeNull();
    await alice.api.restarts.cancel({ uuid: paper });
    h.daemon.servers.get(paper)!.state = "offline";
    h.daemon.requests.length = 0;
    expect(await alice.api.restarts.start({ uuid: paper, countdown: cfg() })).toBeNull();
    expect(powers(paper)).toEqual(["restart"]);
  });

  it("rechten en ondersteuning", async () => {
    await expect(bob.api.restarts.start({ uuid: paper, countdown: cfg() })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(sub.api.restarts.start({ uuid: paper, countdown: cfg() })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await sub.api.restarts.status({ uuid: paper })).toBeNull();
    await expect(alice.api.restarts.start({ uuid: other, countdown: cfg() })).rejects.toMatchObject({ message: "COUNTDOWN_NOT_SUPPORTED" });
    await expect(alice.api.restarts.start({ uuid: paper, countdown: cfg({ warnings: [60, 60] }) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(alice.api.restarts.start({ uuid: paper, countdown: cfg({ message: "twee\nregels" }) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("schema's met aftellen", () => {
  it("valideert: alleen bij restart en Minecraft", async () => {
    await expect(alice.api.schedules.create({ uuid: paper, name: "x", cron: "0 4 * * *", action: "command", payload: "say hi", active: true, countdown: cfg() })).rejects.toMatchObject({ message: "COUNTDOWN_RESTART_ONLY" });
    await expect(alice.api.schedules.create({ uuid: other, name: "x", cron: "0 4 * * *", action: "restart", payload: null, active: true, countdown: cfg() })).rejects.toMatchObject({ message: "COUNTDOWN_NOT_SUPPORTED" });
    const plain = await alice.api.schedules.create({ uuid: other, name: "gewoon", cron: "0 4 * * *", action: "restart", payload: null, active: true });
    expect(plain.countdown).toBeNull();
  });

  it("begint vóór het cron-tijdstip zodat de herstart erop valt; runNow telt vanaf nu af", async () => {
    const s = await alice.api.schedules.create({ uuid: paper, name: "Nacht", cron: "0 4 * * *", action: "restart", payload: null, active: true, countdown: cfg({ warnings: [300, 10] }) });
    expect(s.countdown).toEqual({ warnings: [300, 10], message: null, language: "nl", onlyWithPlayers: true });
    expect((await alice.api.schedules.list({ uuid: paper })).find((x) => x.id === s.id)!.countdown).toMatchObject({ warnings: [300, 10] });
    const now = new Date();
    const at = new Date(now.getTime() + 200_000); // binnen de 300 s
    await getDb().update(schema.schedules).set({ nextRunAt: at }).where(eq(schema.schedules.id, s.id));
    // Nog verder weg: niet starten.
    await getDb().update(schema.schedules).set({ nextRunAt: new Date(now.getTime() + 400_000) }).where(eq(schema.schedules.id, s.id));
    await tick(now);
    expect(await alice.api.restarts.status({ uuid: paper })).toBeNull();
    await getDb().update(schema.schedules).set({ nextRunAt: at }).where(eq(schema.schedules.id, s.id));
    await tick(now);
    const st = (await alice.api.restarts.status({ uuid: paper }))!;
    expect(st).toMatchObject({ scheduleId: s.id, restartAt: at });
    expect(said(paper)).toEqual(["De server herstart over 5 minuten."]);
    const [row] = await getDb().select().from(schema.schedules).where(eq(schema.schedules.id, s.id));
    expect(row!.nextRunAt!.getTime()).toBeGreaterThan(at.getTime());
    await tick(now); // geen tweede aftelling
    await countdownTick(new Date(at.getTime() + 1));
    expect(powers(paper)).toEqual(["restart"]);
    const [after] = await getDb().select().from(schema.schedules).where(eq(schema.schedules.id, s.id));
    expect(after!.lastResult).toBe("ok");

    online(paper); // na de herstart staat de nep-server op "starting"
    await alice.api.schedules.runNow({ id: s.id });
    const now2 = (await alice.api.restarts.status({ uuid: paper }))!;
    expect(now2.restartAt.getTime() - Date.now()).toBeGreaterThan(290_000);
    await alice.api.restarts.cancel({ uuid: paper });
    const [cancelled] = await getDb().select().from(schema.schedules).where(eq(schema.schedules.id, s.id));
    expect(cancelled!.lastResult).toBe("error: cancelled");
  });
});
