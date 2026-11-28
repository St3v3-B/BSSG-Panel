// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { render } from "@testing-library/react";
import { httpBatchLink } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildWebmailRouter, type WebmailImplementation, type WebmailSessionCtx } from "@panel/api/webmail";
import { createWebmailMock, mockWebmailSession, MOCK_WEBMAIL_PASSWORD } from "@panel/api/mock/webmail";
import { LocaleProvider } from "@/app/_lib/i18n";
import { WebmailApp } from "@/app/_components/webmail/app";
import { makeWebmailQueryClient, WebmailTRPCProvider, wm } from "@/app/_components/webmail/trpc";
import { sanitizeMail, shownHost } from "@/app/_components/webmail/lib/sanitize";
import { replyRecipients, htmlToText, cleanPastedHtml } from "@/app/_components/webmail/compose-utils";
import { baseSubject, initials, replySubject } from "@/app/_components/webmail/lib/mail-utils";

/** Rendert de webmail met een echte tRPC-client tegen een verse webmail-mock (in-process). */
function renderWebmail(opts: { session?: WebmailSessionCtx | null; patch?: (m: WebmailImplementation) => void } = {}) {
  const mock = createWebmailMock();
  opts.patch?.(mock);
  const router = buildWebmailRouter(mock);
  let session = opts.session === undefined ? mockWebmailSession("sanne") : opts.session;
  const bodies: Array<{ path: string; input: unknown }> = [];
  const client = wm.createClient({
    links: [
      httpBatchLink({
        url: "http://mail.panel.test/api/webmail/trpc",
        transformer: superjson,
        fetch: async (url, init) => {
          const req = new Request(String(url), init as RequestInit);
          const path = new URL(req.url).pathname.replace("/api/webmail/trpc/", "");
          if (req.method === "POST") {
            const raw = JSON.parse(await req.clone().text()) as Record<string, unknown>;
            path.split(",").forEach((p, i) => bodies.push({ path: p, input: superjson.deserialize(raw[String(i)] as never) }));
          }
          const res = await fetchRequestHandler({
            endpoint: "/api/webmail/trpc",
            req,
            router,
            createContext: ({ resHeaders }) => ({ session, ip: null, userAgent: null, resHeaders }),
          });
          // Na een geslaagde login heeft de "browser" een sessie.
          if (path.split(",").includes("auth.login") && res.ok) session = mockWebmailSession("sanne");
          return res;
        },
      }),
    ],
  });
  const qc = makeWebmailQueryClient();
  qc.setDefaultOptions({ queries: { retry: false, staleTime: 60_000, refetchOnWindowFocus: false }, mutations: { retry: false } });
  const r = render(
    <LocaleProvider initial="nl">
      <WebmailTRPCProvider client={client} queryClient={qc}>
        <WebmailApp />
      </WebmailTRPCProvider>
    </LocaleProvider>,
  );
  return { ...r, bodies, calls: (p: string) => bodies.filter((b) => b.path === p).map((b) => b.input) };
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  // jsdom mist een paar layout-API's die ProseMirror aanroept.
  const rect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) });
  Range.prototype.getBoundingClientRect = rect as never;
  Range.prototype.getClientRects = (() => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} })) as never;
  if (!document.elementFromPoint) document.elementFromPoint = () => null;
});
beforeEach(() => {
  localStorage.clear();
  document.title = "";
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const rows = () => screen.getAllByTestId("webmail-row");
const rowWith = (re: RegExp) => rows().find((r) => re.test(r.textContent ?? ""))!;

describe("hulpfuncties", () => {
  it("sanitizeMail blokkeert externe afbeeldingen, laat ze via de proxy toe en vindt misleidende links", () => {
    const html = `<p onclick="x()">Hoi<script>alert(1)</script></p><img src="https://tracker.example/p.gif" alt="t"><div style="background:url(https://x.example/b.png)">a</div><a href="https://evil.example/login">www.bank.nl</a><a href="https://bank.nl/x">bank.nl</a><img src="cid:logo@x">`;
    const blocked = sanitizeMail(html, { allowRemote: false, origin: "https://mail.panel.test", proxy: (u) => `P(${u})`, cid: (id) => (id === "logo@x" ? "/att?logo" : null) });
    expect(blocked.blocked).toBe(2);
    expect(blocked.srcdoc).not.toContain("tracker.example");
    expect(blocked.srcdoc).not.toContain("<script");
    expect(blocked.srcdoc).not.toContain("onclick");
    expect(blocked.srcdoc).toContain("/att?logo");
    expect(blocked.srcdoc).toContain("Content-Security-Policy");
    expect(blocked.srcdoc).toContain("script-src 'none'");
    expect(blocked.deceptive).toEqual([{ text: "www.bank.nl", href: "https://evil.example/login", shownHost: "bank.nl", realHost: "evil.example" }]);
    const allowed = sanitizeMail(html, { allowRemote: true, origin: "https://mail.panel.test", proxy: (u) => `https://mail.panel.test/p?u=${encodeURIComponent(u)}`, cid: () => null });
    expect(allowed.blocked).toBe(0);
    expect(allowed.srcdoc).toContain(`https://mail.panel.test/p?u=${encodeURIComponent("https://tracker.example/p.gif")}`);
    expect(allowed.srcdoc).toContain('target="_blank"');
    expect(allowed.srcdoc).toContain("noopener");
  });

  it("shownHost, onderwerpen, initialen, ontvangers, html→tekst en Word-plakwerk", () => {
    expect(shownHost("https://www.Bank.nl/inloggen")).toBe("bank.nl");
    expect(shownHost("Klik hier")).toBeNull();
    expect(baseSubject("Re: Fwd: AW: Offerte")).toBe("Offerte");
    expect(replySubject("Offerte")).toBe("Re: Offerte");
    expect(replySubject("RE: Offerte")).toBe("RE: Offerte");
    expect(initials("Anna de Vries", "a@x.nl")).toBe("AV");
    expect(initials(null, "info@x.nl")).toBe("I");
    const own = new Set(["sanne@panel.test"]);
    const m = { from: { name: "Anna", address: "anna@x.nl" }, to: [{ name: null, address: "sanne@panel.test" }, { name: null, address: "bram@x.nl" }], cc: [{ name: null, address: "carla@x.nl" }], replyTo: [] };
    expect(replyRecipients(m, own, false)).toEqual({ to: [{ name: "Anna", address: "anna@x.nl" }], cc: [] });
    expect(replyRecipients(m, own, true)).toEqual({ to: [{ name: "Anna", address: "anna@x.nl" }], cc: [{ name: null, address: "bram@x.nl" }, { name: null, address: "carla@x.nl" }] });
    // eigen verzonden bericht: antwoord gaat naar de oorspronkelijke ontvanger
    expect(replyRecipients({ ...m, from: { name: null, address: "sanne@panel.test" }, to: [{ name: null, address: "bram@x.nl" }], cc: [] }, own, false).to).toEqual([{ name: null, address: "bram@x.nl" }]);
    expect(htmlToText("<p>Hoi <b>Anna</b></p><ul><li>een</li></ul><blockquote>oud</blockquote>")).toBe("Hoi Anna\n\n• een\n\n> oud");
    expect(cleanPastedHtml('<p class=MsoNormal style="mso-line-height:1">Hoi<o:p></o:p></p><!--[if gte mso 9]>x<![endif]-->')).toBe('<p style="">Hoi</p>');
  });
});

describe("Webmail", () => {
  it("inloggen: foutmelding bij een verkeerd wachtwoord, daarna de inbox", async () => {
    const r = renderWebmail({ session: null });
    const addr = await screen.findByTestId("webmail-login-address");
    expect(screen.getByRole("heading", { name: "Inloggen op je mailbox" })).toBeTruthy();
    fireEvent.change(addr, { target: { value: "sanne@panel.test" } });
    fireEvent.change(screen.getByTestId("webmail-login-password"), { target: { value: "fout-wachtwoord" } });
    fireEvent.click(screen.getByTestId("webmail-login-submit"));
    expect((await screen.findByTestId("webmail-login-error")).textContent).toBe("Dat e-mailadres en wachtwoord horen niet bij elkaar.");
    fireEvent.change(screen.getByTestId("webmail-login-password"), { target: { value: MOCK_WEBMAIL_PASSWORD } });
    fireEvent.click(screen.getByTestId("webmail-login-submit"));
    expect(await screen.findByTestId("webmail-shell")).toBeTruthy();
    expect(r.calls("auth.login")).toEqual([
      { address: "sanne@panel.test", password: "fout-wachtwoord" },
      { address: "sanne@panel.test", password: MOCK_WEBMAIL_PASSWORD },
    ]);
    await waitFor(() => expect(rows().length).toBeGreaterThan(5));
  });

  it("lijst: gesprekken, ongelezen vet, tellers en tabtitel; mappen wisselen en lege toestand", async () => {
    renderWebmail();
    await waitFor(() => expect(rows().length).toBeGreaterThan(5));
    const offerte = rowWith(/Offerte herontwerp website/);
    expect(offerte.dataset.unread).toBe("true");
    expect(within(offerte).getByText("3")).toBeTruthy(); // drie berichten in de inbox in dit gesprek
    const inbox = await screen.findAllByTestId("webmail-folder-inbox");
    const unseen = Number(within(inbox[0]!).getByTestId("webmail-folder-count").textContent);
    expect(unseen).toBeGreaterThan(0);
    await waitFor(() => expect(document.title).toBe(`(${unseen}) Inbox · sanne@panel.test`));
    fireEvent.click(screen.getAllByTestId("webmail-folder-trash")[0]!);
    await waitFor(() => expect(screen.getByTestId("webmail-list-title").textContent).toMatch(/Prullenbak/));
    await waitFor(() => expect(rowWith(/Kubernetes voor beginners/)).toBeTruthy());
    // nieuwe map: leeg
    fireEvent.click(screen.getAllByTestId("webmail-folder-new")[0]!);
    fireEvent.change(await screen.findByTestId("webmail-folder-name"), { target: { value: "Projecten" } });
    fireEvent.submit(screen.getByTestId("webmail-folder-name").closest("form")!);
    expect(await screen.findByTestId("webmail-empty")).toBeTruthy();
    expect(screen.getByText("Deze map is leeg")).toBeTruthy();
    expect(screen.getByTestId("webmail-list-title").textContent).toMatch(/Projecten/);
  });

  it("lezen: externe afbeeldingen geblokkeerd, tonen laadt ze via de proxy; 'altijd tonen' zet de afzender op de lijst", async () => {
    const r = renderWebmail();
    await waitFor(() => expect(rows().length).toBeGreaterThan(5));
    fireEvent.click(rowWith(/De week in hosting: PHP 8\.5/));
    const bar = await screen.findByTestId("webmail-images-blocked");
    expect(bar.textContent).toMatch(/externe afbeeldingen zijn geblokkeerd/);
    const frame = () => screen.getByTestId("webmail-frame") as HTMLIFrameElement;
    expect(frame().getAttribute("srcdoc")).not.toContain("images.hostingnieuws.example");
    expect(frame().getAttribute("sandbox")).toBe("allow-popups allow-popups-to-escape-sandbox allow-same-origin");
    fireEvent.click(within(bar).getByTestId("webmail-images-show"));
    await waitFor(() => expect(frame().getAttribute("srcdoc")).toContain(`/api/webmail/image-proxy?url=${encodeURIComponent("https://images.hostingnieuws.example/header-november.png")}`));
    expect(screen.queryByTestId("webmail-images-blocked")).toBeNull();
    // Afmelden-knop (List-Unsubscribe)
    expect(screen.getByTestId("webmail-unsubscribe")).toBeTruthy();
    // gelezen gemarkeerd
    await waitFor(() => expect(r.calls("messages.flags").some((i) => (i as { add: string[] }).add.includes("\\Seen"))).toBe(true));
    // altijd tonen (ander bericht van dezelfde afzender)
    fireEvent.click(rowWith(/IPv6-only VPS/));
    const bar2 = await screen.findByTestId("webmail-images-blocked");
    fireEvent.click(within(bar2).getByTestId("webmail-images-always"));
    await waitFor(() => expect(r.calls("settings.update")).toEqual([{ externalImagesAllowlist: ["codehub.example", "nieuwsbrief@hostingnieuws.example"] }]));
    await waitFor(() => expect(screen.queryByTestId("webmail-images-blocked")).toBeNull());
  });

  it("waarschuwt bij mislukte SPF/DKIM/DMARC en misleidende links", async () => {
    renderWebmail();
    await waitFor(() => expect(rows().length).toBeGreaterThan(5));
    fireEvent.click(rowWith(/Actie vereist/));
    const auth = await screen.findByTestId("webmail-auth-warning");
    expect(auth.textContent).toMatch(/SPF, DKIM, DMARC mislukt/);
    expect(screen.getByTestId("webmail-deceptive-warning").textContent).toMatch(/maar gaat eigenlijk naar “panel-test-beveiliging\.example”/);
  });

  it("opstellen + versturen ongedaan maken: send pas na de aftelling, ongedaan maken opent het venster weer", async () => {
    const r = renderWebmail();
    await waitFor(() => expect(rows().length).toBeGreaterThan(5));
    fireEvent.click(screen.getAllByTestId("webmail-compose")[0]!);
    const win = await screen.findByTestId("webmail-composer");
    // De handtekening staat als eigen, bewerkbaar veld in het venster (gevuld met die van de afzender).
    await waitFor(() => expect(within(win).getByTestId("webmail-signature-editor").textContent).toContain("Sanne Visser"));
    expect(within(win).getByTestId("webmail-signature-editor").getAttribute("contenteditable")).toBe("true");
    const to = within(win).getByTestId("webmail-to-input");
    fireEvent.change(to, { target: { value: "anna@studio-noord.example," } });
    expect(within(win).getAllByTestId("webmail-chip")).toHaveLength(1);
    fireEvent.change(within(win).getByTestId("webmail-subject-input"), { target: { value: "Planning" } });
    fireEvent.click(within(win).getByTestId("webmail-send"));
    const toast = await screen.findByTestId("webmail-toast-undo");
    expect(toast.textContent).toMatch(/Wordt verstuurd over (10|9)/);
    expect(screen.queryByTestId("webmail-composer")).toBeNull();
    fireEvent.click(screen.getByTestId("webmail-undo-send"));
    const back = await screen.findByTestId("webmail-composer");
    expect((within(back).getByTestId("webmail-subject-input") as HTMLInputElement).value).toBe("Planning");
    expect(r.calls("compose.send")).toHaveLength(0);
    // Nu wel versturen; sluiten van de toast verstuurt meteen.
    fireEvent.click(within(back).getByTestId("webmail-send"));
    await screen.findByTestId("webmail-toast-undo");
    fireEvent.click(within(screen.getByTestId("webmail-toast-undo")).getByRole("button", { name: "Sluiten" }));
    await waitFor(() => expect(r.calls("compose.send")).toHaveLength(1));
    const sent = r.calls("compose.send")[0] as { to: Array<{ address: string }>; subject: string; from: string; html: string; text: string };
    expect(sent.to.map((x) => x.address)).toEqual(["anna@studio-noord.example"]);
    expect(sent.subject).toBe("Planning");
    expect(sent.from).toBe("sanne@panel.test");
    expect(sent.html).toContain("Sanne Visser"); // handtekening
    expect(await screen.findByTestId("webmail-toast-sent")).toBeTruthy();
  });

  it("versturen gaat vanzelf na 10 seconden", async () => {
    const r = renderWebmail();
    await waitFor(() => expect(rows().length).toBeGreaterThan(5));
    fireEvent.click(rowWith(/Lunch vrijdag/));
    fireEvent.click(await screen.findByTestId("webmail-reply"));
    const win = await screen.findByTestId("webmail-composer");
    expect(within(win).getAllByTestId("webmail-chip").map((c) => c.getAttribute("title"))).toEqual(["Eva de Boer <eva.deboer@example.net>"]);
    expect((within(win).getByTestId("webmail-subject-input") as HTMLInputElement).value).toBe("Re: Lunch vrijdag?");
    fireEvent.click(within(win).getByTestId("webmail-send"));
    await screen.findByTestId("webmail-toast-undo");
    await new Promise((res) => setTimeout(res, 8000));
    expect(r.calls("compose.send")).toHaveLength(0);
    await waitFor(() => expect(r.calls("compose.send")).toHaveLength(1), { timeout: 4000 });
    const sent = r.calls("compose.send")[0] as { inReplyTo: string | null; replyTo: { kind: string } | null; references: string[] };
    expect(sent.inReplyTo).toBeTruthy();
    expect(sent.references).toContain(sent.inReplyTo);
    expect(sent.replyTo?.kind).toBe("reply");
  });

  it("sneltoetsen: j/Enter openen, s ster, e archiveert, ? hulp, Ctrl+K palet, c opstellen", async () => {
    const r = renderWebmail();
    await waitFor(() => expect(rows().length).toBeGreaterThan(5));
    const first = rows()[0]!;
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => expect(rows()[0]!.dataset.focus).toBe("true"));
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => expect(rows()[1]!.dataset.focus).toBe("true"));
    fireEvent.keyDown(window, { key: "k" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(await screen.findByTestId("webmail-reader")).toBeTruthy();
    expect(first.textContent).toContain(screen.getByTestId("webmail-subject").textContent!.slice(0, 20));
    fireEvent.keyDown(window, { key: "s" });
    await waitFor(() => expect(r.calls("messages.flags").some((i) => (i as { add: string[] }).add.includes("\\Flagged"))).toBe(true));
    const before = rows().length;
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(r.calls("messages.archive")).toHaveLength(1));
    await waitFor(() => expect(rows().length).toBe(before - 1));
    expect(await screen.findByTestId("webmail-toast-archived")).toBeTruthy();
    fireEvent.keyDown(window, { key: "?" });
    expect(await screen.findByTestId("webmail-shortcuts")).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("webmail-shortcuts")).toBeNull());
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const pal = await screen.findByTestId("webmail-palette");
    fireEvent.change(within(pal).getByTestId("webmail-palette-input"), { target: { value: "Verzonden" } });
    fireEvent.keyDown(within(pal).getByTestId("webmail-palette-input"), { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("webmail-list-title").textContent).toMatch(/Verzonden/));
    fireEvent.keyDown(window, { key: "c" });
    expect(await screen.findByTestId("webmail-composer")).toBeTruthy();
  });

  it("live: een nieuw bericht verschijnt bovenaan met animatie en de teller loopt op", async () => {
    process.env.NEXT_PUBLIC_WEBMAIL_MOCK_EVERY_MS = "300";
    try {
      renderWebmail();
      await waitFor(() => expect(rows().length).toBeGreaterThan(5));
      const count = () => Number(within(screen.getAllByTestId("webmail-folder-inbox")[0]!).getByTestId("webmail-folder-count").textContent);
      const before = count();
      await waitFor(() => expect(rows()[0]!.className).toContain("wm-arrive"), { timeout: 5000 });
      expect(count()).toBeGreaterThan(before);
      expect(rows()[0]!.dataset.unread).toBe("true");
    } finally {
      delete process.env.NEXT_PUBLIC_WEBMAIL_MOCK_EVERY_MS;
    }
  });

  it("instellingen: afwezigheid opslaan, wachtwoord wijzigen (validatie + fout), afbeeldingenlijst", async () => {
    const r = renderWebmail();
    await waitFor(() => expect(rows().length).toBeGreaterThan(5));
    fireEvent.click(screen.getByTestId("webmail-settings-open"));
    const dlg = await screen.findByTestId("webmail-settings");
    fireEvent.click(within(dlg).getByTestId("webmail-settings-tab-vacation"));
    const vac = await within(dlg).findByTestId("webmail-vacation");
    fireEvent.click(within(vac).getByTestId("webmail-vacation-toggle"));
    fireEvent.change(within(vac).getByTestId("webmail-vacation-subject"), { target: { value: "Op vakantie" } });
    fireEvent.click(within(vac).getByTestId("webmail-vacation-save"));
    await waitFor(() => expect(r.calls("vacation.set")).toHaveLength(1));
    expect(r.calls("vacation.set")[0]).toMatchObject({ enabled: true, subject: "Op vakantie" });

    fireEvent.click(within(dlg).getByTestId("webmail-settings-tab-security"));
    const pw = await within(dlg).findByTestId("webmail-password");
    fireEvent.change(within(pw).getByTestId("webmail-pw-current"), { target: { value: "fout" } });
    fireEvent.change(within(pw).getByTestId("webmail-pw-new"), { target: { value: "kort" } });
    expect(within(pw).getByText("Gebruik minstens 12 tekens.")).toBeTruthy();
    fireEvent.change(within(pw).getByTestId("webmail-pw-new"), { target: { value: "een-heel-nieuw-wachtwoord" } });
    fireEvent.change(within(pw).getByTestId("webmail-pw-repeat"), { target: { value: "een-heel-nieuw-wachtwoord" } });
    fireEvent.click(within(pw).getByTestId("webmail-pw-submit"));
    expect(await within(pw).findByText("Je huidige wachtwoord klopt niet.")).toBeTruthy();
    fireEvent.change(within(pw).getByTestId("webmail-pw-current"), { target: { value: MOCK_WEBMAIL_PASSWORD } });
    fireEvent.click(within(pw).getByTestId("webmail-pw-submit"));
    expect((await within(pw).findByTestId("webmail-pw-done")).textContent).toMatch(/2 andere sessies uitgelogd/);

    fireEvent.click(within(dlg).getByTestId("webmail-settings-tab-images"));
    const img = await within(dlg).findByTestId("webmail-images");
    fireEvent.change(within(img).getByTestId("webmail-images-input"), { target: { value: "geen domein" } });
    fireEvent.submit(within(img).getByTestId("webmail-images-input").closest("form")!);
    expect(within(img).getByText("Vul een e-mailadres of domein in.")).toBeTruthy();
    fireEvent.change(within(img).getByTestId("webmail-images-input"), { target: { value: "Nieuws.Example" } });
    fireEvent.submit(within(img).getByTestId("webmail-images-input").closest("form")!);
    await waitFor(() => expect(within(img).getAllByTestId("webmail-images-entry").map((e) => e.textContent)).toContain("nieuws.example"));

    fireEvent.click(within(dlg).getByTestId("webmail-settings-tab-general"));
    fireEvent.click(await within(dlg).findByTestId("webmail-opt-light"));
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(localStorage.getItem("webmail_theme")).toBe("light");
    await waitFor(() => expect(r.calls("settings.update")).toContainEqual({ theme: "light" }));
  });

  it("bulkacties: meerdere gesprekken selecteren en als gelezen markeren", async () => {
    const r = renderWebmail();
    await waitFor(() => expect(rows().length).toBeGreaterThan(5));
    const unread = rows().filter((x) => x.dataset.unread === "true").slice(0, 2);
    unread.forEach((row) => fireEvent.click(within(row).getByTestId("webmail-row-select")));
    expect((await screen.findByTestId("webmail-selected-count")).textContent).toBe("2 geselecteerd");
    fireEvent.click(screen.getByTestId("webmail-bulk-read"));
    await waitFor(() => expect(r.calls("messages.flags")).toHaveLength(1));
    expect((r.calls("messages.flags")[0] as { add: string[] }).add).toEqual(["\\Seen"]);
    await waitFor(() => expect(unread.every((x) => x.dataset.unread === "false")).toBe(true));
  });
});
