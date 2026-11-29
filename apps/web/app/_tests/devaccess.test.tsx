// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serverTabs } from "@/app/_components/server/server-tabs";
import { ApiKeysCard } from "@/app/_components/account/api-keys-card";
import { endpointVisibility, groupEndpoints, schemaSketch, searchGroups, visibleGroups, type OpenApiDoc } from "@/app/_components/developers/openapi-doc";
import { ApiHub, tabFromHash } from "@/app/_components/developers/api-hub";
import { sshCommand } from "@/app/_components/developers/access";
import { planTry } from "@/app/_components/developers/try-it";
import AccountPage from "@/app/(panel)/account/page";
import { apiKeyName, metadataText } from "@/app/_components/admin/activity";
import { closeText, WebTerminal } from "@/app/_components/server/web-terminal";
import { TerminalAllowedSection, TerminalSettingsCard } from "@/app/_components/admin/terminal-toggles";
import { quickstart } from "@/app/_lib/api-examples";
import { getT } from "@/app/_lib/i18n";
import { TerminalSession, type TerminalSocket } from "@/app/_lib/terminal";
import { buildOpenApi } from "@/server/rest/openapi";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/", useParams: () => ({}), useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

// xterm draait niet in jsdom: een nep-terminal die invoer en uitvoer bijhoudt.
const xt = vi.hoisted(() => ({ written: [] as string[], onData: null as null | ((d: string) => void) }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    loadAddon() {}
    open() {}
    onData(cb: (d: string) => void) {
      xt.onData = cb;
    }
    onResize() {}
    write(d: string | Uint8Array) {
      xt.written.push(typeof d === "string" ? d : new TextDecoder().decode(d));
    }
    reset() {
      xt.written.length = 0;
    }
    focus() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
});
afterEach(cleanup);

const SITE = "c0ffee00-1234-4abc-8def-0123456789ab";
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("terminal-tab", () => {
  const keys = (permissions: Parameters<typeof serverTabs>[0]["permissions"], enabled = true) =>
    serverTabs({ uuid: SITE, type: "web", isOwner: false, permissions, terminal: { enabled } }).map((x) => x.key);
  it("alleen met terminal + files.write en als de admin hem toestaat", () => {
    expect(keys(["terminal", "files.read", "files.write"])).toContain("terminal");
    expect(keys(["files.read", "files.write"])).not.toContain("terminal");
    expect(keys(["terminal", "files.read"])).not.toContain("terminal");
    expect(keys(["terminal", "files.read", "files.write"], false)).not.toContain("terminal");
  });
});

describe("API-sleutels (tabblad Sleutels)", () => {
  it("sleutel maken beperkt tot één server, eenmalig tonen, intrekken", async () => {
    const { bodies } = renderWithTrpc(<ApiKeysCard />, { session: sessionFor("user") });
    expect(await screen.findByText("Nog geen API-sleutels.")).toBeTruthy();
    fireEvent.click(screen.getByTestId("api-key-new"));
    const form = screen.getByTestId("api-key-form");
    fireEvent.change(within(form).getByLabelText("Naam"), { target: { value: "deploy" } });
    fireEvent.click(within(form).getByTestId("api-key-limit"));
    const submit = within(form).getByTestId("api-key-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true); // nog geen server gekozen
    const [box] = await within(form).findAllByTestId("api-key-server");
    fireEvent.click(box!);
    fireEvent.click(submit);
    expect((await screen.findByTestId("api-key-value")).textContent).toMatch(/^pk_mock1_/);
    const [input] = inputs(bodies, "account.createApiKey") as Array<{ name: string; permissions: string[]; serverUuids: string[]; expiresAt: Date | null }>;
    expect(input).toMatchObject({ name: "deploy", permissions: ["console.read", "files.read"], expiresAt: null });
    expect(input!.serverUuids).toHaveLength(1);
    const row = await screen.findByTestId("api-key-row");
    expect(row.textContent).toContain("1 server");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(within(row).getByTestId("api-key-revoke"));
    await waitFor(() => expect(inputs(bodies, "account.revokeApiKey")).toHaveLength(1));
    await screen.findByText("Nog geen API-sleutels.");
  });

  it("terminal aanvinken zet ook bestanden lezen en wijzigen aan", async () => {
    const { bodies } = renderWithTrpc(<ApiKeysCard />, { session: sessionFor("user"), locale: "en" });
    fireEvent.click(await screen.findByTestId("api-key-new"));
    const form = screen.getByTestId("api-key-form");
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "ssh" } });
    fireEvent.click(within(form).getByLabelText(/Terminal \(SSH\)/));
    fireEvent.click(within(form).getByTestId("api-key-submit"));
    await screen.findByTestId("api-key-value");
    const [input] = inputs(bodies, "account.createApiKey") as Array<{ permissions: string[]; serverUuids: string[] }>;
    expect(input!.permissions).toEqual(expect.arrayContaining(["terminal", "files.read", "files.write"]));
    expect(input!.serverUuids).toEqual([]);
  });
});

describe("API-pagina", () => {
  const doc = buildOpenApi("https://panel.test") as unknown as OpenApiDoc;
  const OWN = "3a1d9b7c-5e6f-4a8b-9c0d-112233445566"; // server van gebruiker 2 in de mock
  const docFetch = (other?: (url: string) => Response) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => (String(url).endsWith("openapi.json") ? new Response(JSON.stringify(doc)) : (other?.(String(url)) ?? new Response("[]"))));
  const ALL_ON = { games: true, websites: true, databases: true, backups: true, gitDeploy: true, statusPages: true, mail: true };
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("groepeert per tag en schetst schema's", () => {
    const g = groupEndpoints(doc);
    expect(g.map((x) => x.tag)).toEqual(["account", "servers", "files", "backups", "databases"]);
    expect(schemaSketch({ type: "object", properties: { a: { type: "string", format: "uuid" }, b: { type: "integer" } }, required: ["a"] })).toEqual({ a: "string (uuid)", "b?": "integer" });
  });

  it("zichtbaarheid: rechten, uitgezette functies en admin-only", () => {
    const g = groupEndpoints(doc);
    const access = { permissions: new Set(["files.read"]), isAdmin: false, features: { ...ALL_ON, backups: false } };
    const { groups, hidden } = visibleGroups(g, access);
    const ops = groups.flatMap((x) => x.endpoints.map((e) => e.op.operationId));
    expect(ops).toEqual(expect.arrayContaining(["getMe", "listServers", "getServer", "listFiles", "readFile"]));
    expect(ops).not.toContain("powerServer");
    expect(ops).not.toContain("writeFile");
    expect(ops).not.toContain("listBackups");
    expect(hidden.feature).toBe(3); // de drie backup-endpoints
    expect(hidden.permission).toBeGreaterThan(0);
    const adminEp = { method: "GET", path: "/admin/x", op: { operationId: "adminX", tags: ["servers"], summary: "x", "x-permission": null, "x-admin": true, responses: {} } };
    expect(endpointVisibility(adminEp, access)).toBe("admin");
    expect(endpointVisibility(adminEp, { ...access, isAdmin: true })).toBe("visible");
    expect(searchGroups(g, "backup", (e) => e.op.summary).map((x) => x.tag)).toEqual(["backups"]);
  });

  it("standaard het tabblad Sleutels; #api-keys en #docs openen het juiste tabblad", async () => {
    docFetch();
    expect(tabFromHash("#api-keys")).toBe("keys");
    expect(tabFromHash("#docs")).toBe("docs");
    expect(tabFromHash("#onzin")).toBeNull();
    renderWithTrpc(<ApiHub origin="https://panel.test" />, { session: sessionFor("user") });
    expect(screen.getByTestId("api-tab-keys").getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByTestId("api-keys-card")).toBeTruthy();
    expect(await screen.findByText("Nog geen API-sleutels.")).toBeTruthy();
    fireEvent.click(screen.getByTestId("api-tab-docs"));
    expect(window.location.hash).toBe("#docs");
    expect(await screen.findAllByTestId("api-endpoint")).not.toHaveLength(0);
    fireEvent.keyDown(screen.getByTestId("api-tab-docs"), { key: "ArrowRight" });
    expect(screen.getByTestId("api-tab-access").getAttribute("aria-selected")).toBe("true");
  });

  it("snel starten: eigen adres en eigen server, nooit een echte sleutel", async () => {
    docFetch();
    const { bodies } = renderWithTrpc(
      <>
        <ApiKeysCard />
        <ApiHub origin="https://panel.test" initialTab="quickstart" />
      </>,
      { session: sessionFor("user"), locale: "en" },
    );
    // eerst een echte sleutel maken: die mag nergens in de voorbeelden terechtkomen
    fireEvent.click(await screen.findByTestId("api-key-new"));
    fireEvent.change(within(screen.getByTestId("api-key-form")).getByLabelText("Name"), { target: { value: "ci" } });
    fireEvent.click(screen.getByTestId("api-key-submit"));
    const key = (await screen.findByTestId("api-key-value")).textContent!;
    expect(inputs(bodies, "account.createApiKey")).toHaveLength(1);
    expect(screen.getByTestId("api-base-url").textContent).toBe("https://panel.test/api/v1");
    await waitFor(() => expect(screen.getByTestId("api-example").textContent).toContain(`https://panel.test/api/v1/servers/${OWN}/power`));
    const curl = screen.getByTestId("api-example").textContent!;
    expect(curl).toContain('curl -s -H "Authorization: Bearer $PANEL_KEY" https://panel.test/api/v1/servers');
    expect(curl).not.toContain(key);
    expect(curl).not.toMatch(/pk_/);
    fireEvent.click(screen.getByRole("tab", { name: "Python" }));
    expect(screen.getByTestId("api-example").textContent).toContain('BASE = "https://panel.test/api/v1"');
    expect(screen.getByTestId("api-example").textContent).toContain(`uuid = "${OWN}"`);
    fireEvent.click(screen.getByRole("tab", { name: "JavaScript" }));
    expect(screen.getByTestId("api-example").textContent).toContain("process.env.PANEL_KEY");
    expect(screen.getByTestId("api-example").textContent).not.toContain(key);
  });

  it("subuser: docs en voorbeelden alleen met zijn rechten; uitgezette functie verborgen; zoeken", async () => {
    docFetch();
    renderWithTrpc(<ApiHub origin="https://panel.test" initialTab="docs" />, {
      session: sessionFor("user"),
      locale: "en",
      patch: (m) => {
        const srv = m.servers as unknown as Record<string, (a: unknown) => unknown>;
        const list = srv.list!;
        srv.list = (a) => (list(a) as Array<object>).map((s) => ({ ...s, isOwner: false }));
        const get = srv.get!;
        srv.get = (a) => ({ ...(get(a) as object), isOwner: false, permissions: ["console.read", "files.read"] });
        const setup = m.setup as unknown as Record<string, (a: unknown) => unknown>;
        const status = setup.status!;
        setup.status = (a) => {
          const s = status(a) as { features: object };
          return { ...s, features: { ...s.features, databases: false } };
        };
      },
    });
    const ops = () => screen.getAllByTestId("api-endpoint").map((e) => e.getAttribute("data-operation"));
    await waitFor(() => expect(ops()).toContain("listFiles"));
    await waitFor(() => expect(ops()).not.toContain("powerServer"));
    expect(ops()).not.toContain("writeFile");
    expect(ops()).not.toContain("listDatabases");
    await waitFor(() => expect(screen.getByTestId("api-doc-hidden").textContent).toMatch(/turned off/));
    fireEvent.change(screen.getByLabelText("Search endpoints"), { target: { value: "files" } });
    expect(screen.getAllByTestId("api-endpoint").every((e) => e.textContent!.includes("files"))).toBe(true);
    fireEvent.change(screen.getByLabelText("Search endpoints"), { target: { value: "zzz-niets" } });
    expect(screen.getByText("No endpoints match your search.")).toBeTruthy();
    fireEvent.click(screen.getByTestId("api-tab-quickstart"));
    await waitFor(() => expect(screen.getByTestId("api-example").textContent).toContain("/stats"));
    expect(screen.getByTestId("api-example").textContent).not.toContain("/power");
    expect(screen.getByTestId("api-example").textContent).not.toContain("files/contents");
  });

  it("probeer het: GET met de geplakte sleutel, zonder cookies, niets opgeslagen", async () => {
    const fetchSpy = docFetch(() => new Response(JSON.stringify([{ uuid: SITE }]), { status: 200 }));
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    renderWithTrpc(<ApiHub origin="https://panel.test" initialTab="docs" />, { session: sessionFor("user") });
    const eps = await screen.findAllByTestId("api-endpoint");
    const list = eps.find((e) => e.getAttribute("data-operation") === "listServers")!;
    expect((within(list).getByTestId("try-send") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/API-sleutel/), { target: { value: "geheim-sleutel" } });
    fireEvent.click(within(list).getByTestId("try-send"));
    expect(await within(list).findByText("Antwoord 200")).toBeTruthy();
    const call = fetchSpy.mock.calls.find(([u]) => String(u) === "/api/v1/servers")!;
    expect(call[1]).toMatchObject({ method: "GET", headers: { authorization: "Bearer geheim-sleutel" }, credentials: "omit" });
    expect(setItem.mock.calls.some((c) => String(c[1]).includes("geheim-sleutel"))).toBe(false);
    expect(window.location.href).not.toContain("geheim-sleutel");
    // alleen GET-endpoints hebben een probeerknop
    const power = await waitFor(() => {
      const p = screen.getAllByTestId("api-endpoint").find((e) => e.getAttribute("data-operation") === "powerServer");
      if (!p) throw new Error("powerServer nog niet zichtbaar");
      return p;
    });
    expect(within(power).queryByTestId("try-send")).toBeNull();
  });

  it("probeer het weigert andere methodes, vreemde adressen en een lege sleutel", () => {
    expect(planTry("POST", "/servers/{uuid}/power", { uuid: SITE }, "k")).toEqual({ ok: false, reason: "method" });
    expect(planTry("DELETE", "/servers", {}, "k")).toEqual({ ok: false, reason: "method" });
    expect(planTry("PUT", "/servers", {}, "k")).toEqual({ ok: false, reason: "method" });
    expect(planTry("GET", "https://evil.test/x", {}, "k")).toEqual({ ok: false, reason: "path" });
    expect(planTry("GET", "//evil.test/x", {}, "k")).toEqual({ ok: false, reason: "path" });
    expect(planTry("GET", "/../auth", {}, "k")).toEqual({ ok: false, reason: "path" });
    expect(planTry("GET", "/servers", {}, "  ")).toEqual({ ok: false, reason: "key" });
    expect(planTry("get", "/servers/{uuid}/files", { uuid: "a/b" }, "k", [{ name: "uuid", in: "path" }, { name: "path", in: "query" }])).toEqual({ ok: true, url: "/api/v1/servers/a%2Fb/files?path=%2F" });
  });

  it("SFTP en SSH: gegevens en ssh-commando van een eigen server", async () => {
    docFetch();
    renderWithTrpc(<ApiHub origin="https://panel.test" initialTab="access" />, { session: sessionFor("user") });
    expect(await screen.findByTestId("sftp-card")).toBeTruthy();
    expect((await screen.findByTestId("ssh-command")).textContent).toBe("ssh -p 2022 sanne.3a1d9b7c@node1.test");
    expect(sshCommand({ host: "node1.test", port: 2022, username: "a.b" })).toBe("ssh -p 2022 a.b@node1.test");
  });

  it("voorbeelden in drie talen bevatten de basis-URL en geen sleutel", () => {
    for (const l of ["curl", "python", "js"] as const) {
      const ex = quickstart("https://x.panel.test/", l);
      expect(ex).toContain("https://x.panel.test/api/v1");
      expect(ex).toContain("PANEL_KEY");
    }
    expect(quickstart("https://panel.test", "curl", { uuid: SITE, permissions: [] })).not.toContain("/power");
  });

  it("accountpagina verwijst naar API in plaats van de sleutels te tonen", async () => {
    renderWithTrpc(<AccountPage />, { session: sessionFor("user") });
    const card = await screen.findByTestId("api-link-card");
    expect(within(card).getByTestId("api-link").getAttribute("href")).toBe("/developers#keys");
    expect(screen.queryByTestId("api-keys-card")).toBeNull();
  });
});

describe("activiteitenlog: via API-sleutel", () => {
  it("toont de naam en laat de sleutelvelden uit de metadata weg", () => {
    const m = { path: "/a", method: "api_key", apiKeyId: 3, apiKeyName: "ci" };
    expect(apiKeyName(m)).toBe("ci");
    expect(metadataText(m)).toBe("path=/a");
    expect(apiKeyName({ path: "/a" })).toBeNull();
    expect(getT().devaccess.viaApiKey("ci")).toContain("ci");
  });
});

class FakeSocket implements TerminalSocket {
  readyState = 0;
  binaryType = "blob";
  sent: Array<string | Uint8Array> = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  send(d: string | ArrayBufferLike | Uint8Array) {
    this.sent.push(typeof d === "string" ? d : new Uint8Array(d as ArrayBuffer));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  json(v: unknown) {
    this.onmessage?.({ data: JSON.stringify(v) });
  }
}

describe("TerminalSession", () => {
  it("auth met venstergrootte, binaire uitvoer/invoer, resize, token-refresh en exit", async () => {
    const sockets: FakeSocket[] = [];
    const out: string[] = [];
    const states: string[] = [];
    let closeInfo: unknown;
    const fetchToken = vi.fn(async (refresh: boolean) => ({ token: refresh ? "t2" : "t1", socketUrl: "wss://node1.test/api/servers/x/terminal" }));
    const s = new TerminalSession({
      fetchToken,
      createSocket: (u) => {
        const x = new FakeSocket(u);
        sockets.push(x);
        return x;
      },
      onOutput: (d) => out.push(new TextDecoder().decode(d)),
      onState: (st, info) => {
        states.push(st);
        if (st === "closed") closeInfo = info;
      },
    });
    await s.start(120, 40);
    const ws = sockets[0]!;
    expect(ws.binaryType).toBe("arraybuffer");
    ws.open();
    expect(JSON.parse(ws.sent[0] as string)).toEqual({ event: "auth", token: "t1", cols: 120, rows: 40 });
    s.write("ls\r"); // nog niet verbonden: genegeerd
    expect(ws.sent).toHaveLength(1);
    ws.json({ event: "auth_success" });
    expect(s.current).toBe("connected");
    ws.onmessage?.({ data: new TextEncoder().encode("$ ").buffer });
    expect(out).toEqual(["$ "]);
    s.write("ls\r");
    expect(new TextDecoder().decode(ws.sent[1] as Uint8Array)).toBe("ls\r");
    s.resize(100, 30);
    expect(JSON.parse(ws.sent[2] as string)).toEqual({ event: "resize", cols: 100, rows: 30 });
    ws.json({ event: "token_expiring", expires_at: "x" });
    await waitFor(() => expect(ws.sent.some((m) => typeof m === "string" && m.includes('"t2"'))).toBe(true));
    expect(fetchToken).toHaveBeenLastCalledWith(true);
    ws.json({ event: "terminal_exit", code: 0 });
    ws.close(1000);
    expect(states.at(-1)).toBe("closed");
    expect(closeInfo).toMatchObject({ code: 1000, exitCode: 0 });
    expect(closeText(getT().devaccess.terminal, { exitCode: 0 })).toContain("0");
    expect(closeText(getT().devaccess.terminal, { code: 4029 })).toBe(getT().devaccess.terminal.closedTooMany);
  });

  it("token ophalen mislukt → gesloten met de melding", async () => {
    let info: unknown;
    const s = new TerminalSession({
      fetchToken: async () => {
        throw new Error("Een beheerder heeft de terminal voor deze server uitgezet.");
      },
      createSocket: (u) => new FakeSocket(u),
      onOutput: () => {},
      onState: (st, i) => st === "closed" && (info = i),
    });
    await s.start(80, 24);
    expect(info).toMatchObject({ message: expect.stringContaining("uitgezet") });
  });
});

describe("WebTerminal (mock-transport)", () => {
  it("verbindt via servers.terminalToken, toont uitvoer en stuurt invoer", async () => {
    xt.written.length = 0;
    const { bodies } = renderWithTrpc(<WebTerminal uuid={SITE} />, { session: sessionFor("admin") });
    await waitFor(() => expect(screen.getByTestId("terminal-state").getAttribute("data-state")).toBe("connected"));
    expect(inputs(bodies, "servers.terminalToken")).toEqual([{ uuid: SITE, refresh: false }]);
    await waitFor(() => expect(xt.written.join("")).toContain("Mock terminal"));
    for (const ch of "pwd\r") xt.onData!(ch);
    await waitFor(() => expect(xt.written.join("")).toContain("/home/container"));
    for (const ch of "exit\r") xt.onData!(ch);
    expect((await screen.findByTestId("terminal-note")).textContent).toContain("exitcode 0");
  });

  it("uitgezet door de admin → melding, geen socket", async () => {
    renderWithTrpc(<WebTerminal uuid={SITE} />, {
      session: sessionFor("admin"),
      patch: (m) => {
        (m.servers as { terminalToken: unknown }).terminalToken = () => {
          throw Object.assign(new Error("TERMINAL_DISABLED"), { code: "FORBIDDEN" });
        };
      },
    });
    expect((await screen.findByTestId("terminal-note")).textContent).toBeTruthy();
  });
});

describe("admin: terminal-schakelaars", () => {
  it("per server en globaal", async () => {
    const { bodies } = renderWithTrpc(
      <>
        <TerminalAllowedSection uuid={SITE} allowed globalEnabled />
        <TerminalSettingsCard />
      </>,
      { session: sessionFor("admin") },
    );
    fireEvent.click(screen.getByTestId("terminal-allowed"));
    await waitFor(() => expect(inputs(bodies, "admin.servers.setTerminalAllowed")).toEqual([{ uuid: SITE, allowed: false }]));
    fireEvent.click(await screen.findByTestId("terminal-enabled"));
    await waitFor(() => expect(inputs(bodies, "admin.settings.update")).toEqual([{ terminalEnabled: false }]));
    await waitFor(() => expect(screen.getByTestId("terminal-settings").textContent).toContain("Geblokkeerd"));
  });
});
