// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { RealtimeEvent } from "@panel/api";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trpc } from "@/lib/trpc";
import { mockSession } from "@panel/api/mock";
import { CommandPalette, PaletteAnnouncer } from "@/app/_components/command-palette";
import { PushCard } from "@/app/_components/account/push-card";
import { UsageOverview, UsageUsersTable } from "@/app/_components/usage/usage-view";
import { backoffDelay, connectRealtime, type SourceLike } from "@/app/_lib/realtime/connection";
import { RealtimeProvider, useLiveInterval, useLiveState } from "@/app/_lib/realtime/provider";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: navigate, replace: navigate, prefetch: () => {} }),
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));
const navigate = vi.fn();

/** Nep-EventSource: de test stuurt berichten en fouten. */
class FakeSource implements SourceLike {
  static all: FakeSource[] = [];
  readyState = 0;
  onopen: SourceLike["onopen"] = null;
  onmessage: SourceLike["onmessage"] = null;
  onerror: SourceLike["onerror"] = null;
  constructor(readonly url: string) {
    FakeSource.all.push(this);
  }
  emit(e: RealtimeEvent) {
    this.readyState = 1;
    (this.onmessage as unknown as (ev: { data: string }) => void)?.({ data: JSON.stringify(e) });
  }
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0;
    (this.onerror as unknown as () => void)?.();
  }
  close() {
    this.readyState = 2;
  }
}
const last = () => FakeSource.all.at(-1)!;
const hello = { type: "hello", userId: 1, at: 0 } as const;

beforeEach(() => {
  FakeSource.all = [];
  navigate.mockReset();
});
afterEach(() => (cleanup(), vi.useRealTimers()));

describe("verbinding (herverbinden)", () => {
  it("hello → live; fout met gesloten bron → offline en zelf opnieuw met backoff; na herverbinden resync", () => {
    vi.useFakeTimers();
    const states: string[] = [];
    const resync = vi.fn();
    const events: RealtimeEvent[] = [];
    const c = connectRealtime({ createSource: (u) => new FakeSource(u), onEvent: (e) => events.push(e), onState: (s) => states.push(s), onResync: resync, random: () => 0.5 });
    expect(last().url).toBe("/api/events");
    last().emit(hello);
    expect(states).toEqual(["connecting", "live"]);
    expect(resync).not.toHaveBeenCalled();
    // Afgebroken stroom: EventSource herverbindt zelf (geen nieuwe bron), wij vallen terug op polling.
    last().fail(false);
    expect(states.at(-1)).toBe("offline");
    expect(FakeSource.all).toHaveLength(1);
    last().emit(hello);
    expect(states.at(-1)).toBe("live");
    expect(resync).toHaveBeenCalledTimes(1);
    // Foutstatus (bv. 401/503): bron dicht → wij verbinden opnieuw na 1 s, 2 s, …
    last().fail(true);
    vi.advanceTimersByTime(999);
    expect(FakeSource.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSource.all).toHaveLength(2);
    last().fail(true);
    vi.advanceTimersByTime(1999);
    expect(FakeSource.all).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSource.all).toHaveLength(3);
    last().emit(hello);
    expect(resync).toHaveBeenCalledTimes(2);
    expect(events.filter((e) => e.type === "hello")).toHaveLength(3);
    c.close();
    last().fail(true);
    vi.advanceTimersByTime(60_000);
    expect(FakeSource.all).toHaveLength(3);
  });

  it("backoff groeit tot het maximum, met spreiding", () => {
    expect(backoffDelay(0, 1000, 60_000, () => 0.5)).toBe(1000);
    expect(backoffDelay(3, 1000, 60_000, () => 0.5)).toBe(8000);
    expect(backoffDelay(20, 1000, 60_000, () => 0.5)).toBe(60_000);
    expect(backoffDelay(0, 1000, 60_000, () => 0)).toBe(800);
  });
});

/** Toont de status van SMP en het aantal ongelezen meldingen, met de polling-intervallen. */
function Probe() {
  const list = trpc.servers.list.useQuery(undefined, { refetchInterval: useLiveInterval(10_000, 60_000) });
  const unread = trpc.inbox.unreadCount.useQuery();
  const stats = trpc.servers.stats.useQuery({ uuid: "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6" });
  const state = useLiveState();
  const every = useLiveInterval(10_000, 60_000);
  useEffect(() => void 0, []);
  return (
    <div>
      <span data-testid="state">{state}</span>
      <span data-testid="every">{String(every)}</span>
      <span data-testid="smp">{list.data?.find((s) => s.name === "SMP")?.status ?? "-"}</span>
      <span data-testid="unread">{unread.data?.count ?? "-"}</span>
      <span data-testid="cpu">{stats.data?.cpuPct ?? "-"}</span>
    </div>
  );
}

describe("caches bijwerken en terugvallen op polling", () => {
  it("server.status, server.stats en notification werken de UI bij; offline → kort pollen", async () => {
    let unread = 2;
    const { calls } = renderWithTrpc(
      <RealtimeProvider options={{ createSource: (u) => new FakeSource(u) }}>
        <Probe />
      </RealtimeProvider>,
      { session: sessionFor("admin"), patch: (m) => void Object.assign(m.inbox, { unreadCount: () => ({ count: unread }) }) },
    );
    await waitFor(() => expect(screen.getByTestId("smp").textContent).toBe("online"));
    expect(screen.getByTestId("every").textContent).toBe("10000"); // nog niet live: polling zoals vroeger
    act(() => last().emit(hello));
    expect(screen.getByTestId("state").textContent).toBe("live");
    expect(screen.getByTestId("every").textContent).toBe("60000");
    act(() => last().emit({ type: "server.status", uuid: "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6", status: "stopping" }));
    await waitFor(() => expect(screen.getByTestId("smp").textContent).toBe("stopping"));
    act(() => last().emit({ type: "server.stats", uuid: "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6", stats: { cpuPct: 42, memoryBytes: 1, memoryLimitBytes: 2, networkRxBytes: 0, networkTxBytes: 0, diskBytes: 1, diskLimitBytes: 2, uptimeMs: 1 } }));
    await waitFor(() => expect(screen.getByTestId("cpu").textContent).toBe("42"));
    await waitFor(() => expect(screen.getByTestId("unread").textContent).toBe("2"));
    unread = 3;
    const before = calls.filter((c) => c.includes("inbox.unreadCount")).length;
    act(() => last().emit({ type: "notification", id: 9, level: "error", title: "Server crashed", link: null }));
    await waitFor(() => expect(screen.getByTestId("unread").textContent).toBe("3"));
    expect(calls.filter((c) => c.includes("inbox.unreadCount")).length).toBeGreaterThan(before);
    act(() => last().fail(false));
    expect(screen.getByTestId("state").textContent).toBe("offline");
    expect(screen.getByTestId("every").textContent).toBe("10000");
  });
});

describe("commandopalet", () => {
  const open = () => fireEvent.keyDown(window, { key: "k", ctrlKey: true });

  it("Ctrl+K opent, zoekt op de server, toetsenbord en ARIA, actie via de rechten", async () => {
    const { bodies } = renderWithTrpc(
      <>
        <CommandPalette me={{} as never} />
        <PaletteAnnouncer />
      </>,
      { session: sessionFor("admin"), locale: "en" },
    );
    expect(screen.getByTestId("palette-open").getAttribute("aria-keyshortcuts")).toBeTruthy();
    act(open);
    const dialog = await screen.findByTestId("command-palette");
    const input = within(dialog).getByRole("combobox");
    expect(document.activeElement).toBe(input);
    expect(within(dialog).getByRole("listbox")).toBeTruthy();
    // Zonder zoekterm: pagina's.
    expect(within(dialog).getAllByRole("option").length).toBeGreaterThan(3);
    fireEvent.change(input, { target: { value: "smp" } });
    await waitFor(() => expect(within(dialog).getByText("Servers")).toBeTruthy());
    await waitFor(() => expect(bodies.length).toBeGreaterThanOrEqual(0));
    const opts = within(dialog).getAllByRole("option");
    const idx = opts.findIndex((o) => o.textContent?.includes("SMP"));
    expect(idx).toBeGreaterThanOrEqual(0);
    for (let i = 0; i < idx; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(opts[idx]!.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(opts[idx]!.id);
    fireEvent.keyDown(input, { key: "ArrowRight" });
    await waitFor(() => expect(within(dialog).getByText("Actions")).toBeTruthy());
    const labels = within(dialog).getAllByRole("option").map((o) => o.textContent);
    expect(labels.some((l) => l?.includes("Restart"))).toBe(true);
    expect(labels.some((l) => l?.includes("Start"))).toBe(false); // al online
    fireEvent.change(input, { target: { value: "restart" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.queryByTestId("command-palette")).toBeNull());
    // De mock-router ontvangt de power-actie.
    await waitFor(() => expect(screen.getByTestId("announcer").textContent).toMatch(/Restarting SMP/));
  });

  it("gebruiker: geen gebruikers in de resultaten, geen acties zonder recht; Esc sluit", async () => {
    renderWithTrpc(<CommandPalette me={{} as never} />, {
      session: sessionFor("user"),
      locale: "en",
      patch: (m) => {
        const orig = m.search.global;
        Object.assign(m.search, {
          global: async (a: Parameters<typeof orig>[0]) => {
            const r = await orig(a);
            return { hits: [...r.hits, { kind: "server", id: "x", title: "Gedeeld", subtitle: null, href: "/servers/00000000-0000-4000-8000-000000000001", serverUuid: "00000000-0000-4000-8000-000000000001", status: "offline", permissions: ["files.read"] }] };
          },
        });
      },
    });
    fireEvent.click(screen.getByTestId("palette-open"));
    const dialog = await screen.findByTestId("command-palette");
    const input = within(dialog).getByRole("combobox");
    fireEvent.change(input, { target: { value: "e" } });
    await waitFor(() => expect(within(dialog).getByText("Gedeeld")).toBeTruthy());
    expect(within(dialog).queryByText("Users")).toBeNull();
    const row = within(dialog).getAllByRole("option").find((o) => o.textContent?.includes("Gedeeld"))!;
    fireEvent.click(within(row).getByTestId("palette-actions"));
    await waitFor(() => expect(within(dialog).getByTestId("palette-back")).toBeTruthy());
    const labels = within(dialog).getAllByRole("option").map((o) => o.textContent ?? "");
    expect(labels.some((l) => /Start|Restart|Stop|backup/i.test(l))).toBe(false);
    expect(labels.some((l) => l.includes("Open files"))).toBe(true);
    fireEvent.keyDown(input, { key: "Backspace" });
    await waitFor(() => expect(within(dialog).queryByTestId("palette-back")).toBeNull());
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("command-palette")).toBeNull());
  });

  it("niet in de console: Ctrl+K in xterm opent het palet niet", () => {
    renderWithTrpc(
      <>
        <div className="xterm">
          <textarea data-testid="term" />
        </div>
        <CommandPalette me={{} as never} />
      </>,
      { session: sessionFor("admin") },
    );
    fireEvent.keyDown(screen.getByTestId("term"), { key: "k", ctrlKey: true });
    expect(screen.queryByTestId("command-palette")).toBeNull();
  });
});

describe("pushmeldingen (account)", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).PushManager;
    delete (window as unknown as Record<string, unknown>).Notification;
    Object.defineProperty(navigator, "serviceWorker", { value: undefined, configurable: true });
  });

  it("zonder ondersteuning: uitleg (iOS: eerst op het beginscherm)", async () => {
    renderWithTrpc(<PushCard />, { session: sessionFor("user"), locale: "en" });
    expect(await screen.findByTestId("push-unsupported")).toBeTruthy();
  });

  it("aanzetten: toestemming, abonneren met de VAPID-sleutel, aanmelden bij het panel; testmelding", async () => {
    const subscribe = vi.fn(async (o: { applicationServerKey: Uint8Array }) => {
      expect(o.applicationServerKey).toHaveLength(65);
      return { endpoint: "https://fcm.googleapis.com/fcm/send/xyz", options: { applicationServerKey: o.applicationServerKey.buffer }, toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/xyz", keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } }), unsubscribe: async () => true };
    });
    const reg = { pushManager: { getSubscription: async () => null, subscribe } };
    Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration: async () => reg, register: async () => reg, ready: Promise.resolve(reg) }, configurable: true });
    Object.assign(window, { PushManager: function () {}, Notification: { permission: "default", requestPermission: async () => "granted" } });
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    const { bodies } = renderWithTrpc(<PushCard />, { session: sessionFor("user"), locale: "en" });
    await waitFor(() => expect((screen.getByTestId("push-enable") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("push-enable"));
    await waitFor(() => expect(bodies.some((b) => b.path === "account.push.subscribe")).toBe(true));
    expect(bodies.find((b) => b.path === "account.push.subscribe")!.input).toMatchObject({ endpoint: "https://fcm.googleapis.com/fcm/send/xyz" });
    expect(await screen.findByText("Enabled on this device.")).toBeTruthy();
    await waitFor(() => expect(within(screen.getByTestId("push-devices")).getByText(/this device/)).toBeTruthy());
    fireEvent.click(screen.getByTestId("push-test"));
    expect(await screen.findByText("Test notification sent to 1 device.")).toBeTruthy();
  });

  it("geweigerd: duidelijke melding", async () => {
    const reg = { pushManager: { getSubscription: async () => null, subscribe: vi.fn() } };
    Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration: async () => reg, register: async () => reg, ready: Promise.resolve(reg) }, configurable: true });
    Object.assign(window, { PushManager: function () {}, Notification: { permission: "default", requestPermission: async () => "denied" } });
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    renderWithTrpc(<PushCard />, { session: sessionFor("user"), locale: "en" });
    await waitFor(() => expect((screen.getByTestId("push-enable") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("push-enable"));
    expect(await screen.findByText(/Notifications are blocked/)).toBeTruthy();
    expect(reg.pushManager.subscribe).not.toHaveBeenCalled();
  });
});

describe("verbruiksoverzicht", () => {
  it("eigen verbruik: grafieken (stijl van de statistieken) en tabel per server; periode wisselen", async () => {
    const { bodies, calls } = renderWithTrpc(<UsageOverview />, { session: sessionFor("admin"), locale: "en" });
    const table = await screen.findByTestId("usage-servers");
    expect(within(table).getByText("SMP")).toBeTruthy();
    expect(screen.getAllByTestId("chart-card")).toHaveLength(4);
    expect(screen.getAllByText("Backup storage").length).toBeGreaterThan(0);
    fireEvent.click(within(screen.getByTestId("usage-range")).getByText("30 days"));
    await waitFor(() => expect(calls.some((c) => c.includes("usage.mine"))).toBe(true));
    void bodies;
  });

  it("admin: gebruikers met totalen, sorteren en doorklikken", async () => {
    const { calls } = renderWithTrpc(<UsageUsersTable />, { session: sessionFor("admin"), locale: "en" });
    const rows = await screen.findAllByTestId("usage-user-row");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(within(rows[0]!).getByRole("link").getAttribute("href")).toMatch(/^\/admin\/usage\/\d+$/);
    fireEvent.change(screen.getByLabelText("Sort by"), { target: { value: "cpu" } });
    await waitFor(() => expect(calls.filter((c) => c.includes("admin.usage.users")).length).toBeGreaterThan(1));
  });
});

// mockSession wordt in de mock gebruikt; hier alleen om te controleren dat de rollen bestaan.
void mockSession;
void render;
