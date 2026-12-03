/**
 * Het tRPC-contract van het panel: elke procedure met toegangsniveau en zod-schema's.
 *
 * Eigenaar: orchestrator. panel-api implementeert dit (apps/web/server/),
 * panel-ui bouwt ertegen (via de mock in ./mock). Wijzigingen alleen via de orchestrator.
 *
 * Toegangsniveaus (afgedwongen in ./trpc-builder.ts, dus niet per procedure opnieuw):
 * - public:  geen sessie nodig
 * - pending: sessie nodig, TOTP mag nog openstaan (voor login-stap 2)
 * - user:    sessie met afgeronde TOTP (als die aan staat), niet geblokkeerd
 * - admin:   user + in admin_discord_ids + TOTP aan én geverifieerd in deze sessie
 *
 * Rechten per server (Permission) controleert de implementatie zelf: de builder weet
 * niet welke server bedoeld is. Fouten: UNAUTHORIZED (geen sessie), FORBIDDEN
 * (geen recht; message "TOTP_REQUIRED" als 2FA ontbreekt), NOT_FOUND, CONFLICT,
 * BAD_REQUEST, PRECONDITION_FAILED (bv. disk vol), BAD_GATEWAY-achtig → "INTERNAL_SERVER_ERROR"
 * met message "DAEMON_UNREACHABLE" als de node niet antwoordt.
 */
import { z } from "zod";
import * as s from "./schemas";
import * as pl from "./players";
import * as pa from "./player-activity";

export type Access = "public" | "pending" | "user" | "admin";

export interface ProcDef<
  K extends "query" | "mutation" = "query" | "mutation",
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> {
  readonly kind: K;
  readonly access: Access;
  readonly input: I;
  readonly output: O;
}

const query = <I extends z.ZodType, O extends z.ZodType>(access: Access, input: I, output: O) =>
  ({ kind: "query", access, input, output }) as const satisfies ProcDef<"query", I, O>;
const mutation = <I extends z.ZodType, O extends z.ZodType>(access: Access, input: I, output: O) =>
  ({ kind: "mutation", access, input, output }) as const satisfies ProcDef<"mutation", I, O>;

const none = z.void();
const byId = z.object({ id: s.Id });
const server = s.ServerRef;
const serverPath = server.extend({ path: s.FilePath });

export const contract = {
  auth: {
    /** null als er geen sessie is. */
    me: query("public", none, s.Me.nullable()),
    branding: query("public", none, s.PanelBranding),
    /** URL naar Discord OAuth2; de callback is de route handler /api/auth/discord/callback. */
    discordLoginUrl: query("public", z.object({ redirectTo: z.string().startsWith("/").optional() }), z.object({ url: z.string() })),
    /** `code` is een TOTP-code (6 cijfers) of een herstelcode (xxxxx-xxxxx); een herstelcode wordt verbruikt. Roteert het sessietoken. */
    verifyTotp: mutation("pending", z.object({ code: z.string().min(6).max(20) }), s.VerifyTotpResult),
    /** Noodaccount (fase 4): wachtwoord + verplichte TOTP. Werkt ook als Discord plat ligt. */
    emergencyLogin: mutation("public", z.object({ password: z.string().min(1), code: z.string().regex(/^\d{6}$/) }), s.Ok),
    /**
     * Backup-login met eigen gebruikersnaam + wachtwoord (standaard uit per gebruiker, zie account.passwordLogin).
     * Zet het sessiecookie zoals een Discord-login: met TOTP aan is de sessie daarna `pending` (auth.verifyTotp).
     * Fouten: UNAUTHORIZED `INVALID_CREDENTIALS` (ook bij onbekende naam of uitgeschakeld), FORBIDDEN `BLOCKED`,
     * TOO_MANY_REQUESTS `TOO_MANY_ATTEMPTS` (per IP en per gebruikersnaam). Niet voor het noodaccount.
     */
    passwordLogin: mutation("public", z.object({ username: z.string().trim().toLowerCase().min(1).max(64), password: z.string().min(1).max(200) }), s.Ok),
    // ---- passkeys (WebAuthn) ----
    /** Opties voor een login met passkey zonder gebruikersnaam (discoverable, userVerification required). Challenge 5 min, eenmalig. TOO_MANY_REQUESTS per IP. */
    passkeyLoginOptions: mutation("public", none, s.PasskeyOptions),
    /**
     * Login met passkey: zet het sessiecookie. Met user verification telt de sessie als geverifieerd (geen TOTP-stap).
     * Fouten: UNAUTHORIZED `INVALID_PASSKEY` (onbekend, verkeerde challenge/origin/handtekening/teller), FORBIDDEN `BLOCKED`,
     * TOO_MANY_REQUESTS `TOO_MANY_ATTEMPTS`.
     */
    passkeyLogin: mutation("public", z.object({ response: s.PasskeyResponse }), s.Ok),
    /** Tweede stap met een passkey in plaats van een TOTP-code (pending sessie). PRECONDITION_FAILED `NO_PASSKEYS`, BAD_REQUEST `TOTP_NOT_ENABLED`. */
    passkeyVerifyOptions: mutation("pending", none, s.PasskeyOptions),
    /** Verifieert de pending sessie met een passkey van dezelfde gebruiker; roteert het sessietoken. BAD_REQUEST `INVALID_PASSKEY`, TOO_MANY_REQUESTS (zelfde teller als TOTP). */
    passkeyVerify: mutation("pending", z.object({ response: s.PasskeyResponse }), s.Ok),
    // ---- einde passkeys ----
    logout: mutation("pending", none, s.Ok),
    /** Verificatielink uit de e-mail (/verify-email?token=…); werkt ook zonder sessie. Ongeldig of verlopen → BAD_REQUEST `INVALID_TOKEN`. */
    verifyEmail: mutation("public", z.object({ token: z.string().min(20).max(200) }), z.object({ ok: z.literal(true), email: z.string() })),
    // ---- uitnodigingen (/invite/<token>, zonder sessie) ----
    /**
     * Wat de uitnodigingspagina toont. Elk ongeldig token (onbekend, verlopen, gebruikt, ingetrokken, geblokkeerde
     * gebruiker) geeft hetzelfde BAD_REQUEST `INVALID_INVITE`; TOO_MANY_REQUESTS `TOO_MANY_ATTEMPTS` per IP.
     */
    inviteInfo: query("public", z.object({ token: s.InviteToken }), s.InviteInfo),
    /** Admin-uitnodiging zonder TOTP: nieuw secret voor de QR-code (vervangt een eerder). BAD_REQUEST `INVALID_INVITE` / `TOTP_NOT_NEEDED`. */
    inviteTotpSetup: mutation("public", z.object({ token: s.InviteToken }), z.object({ secret: z.string(), otpauthUrl: z.string() })),
    /**
     * Accepteert de uitnodiging: wachtwoord (Argon2id) zetten, bij `totp: setup|verify` de code controleren,
     * link verbruiken, oude sessies beëindigen en een nieuwe sessie zetten (cookie). `recoveryCodes` alleen als
     * TOTP hier is aangezet. BAD_REQUEST `INVALID_INVITE`, `INVALID_CODE`, `TOTP_SETUP_FIRST`; TOO_MANY_REQUESTS.
     */
    acceptInvite: mutation(
      "public",
      z.object({ token: s.InviteToken, password: s.LoginPassword, code: z.string().regex(/^\d{6}$/).optional() }),
      z.object({ ok: z.literal(true), recoveryCodes: z.array(z.string()).nullable() }),
    ),
    /**
     * Na een login met een tijdelijk wachtwoord (Me.passwordChangeRequired): nieuw wachtwoord kiezen. Pending-niveau,
     * maar met TOTP aan moet de sessie eerst geverifieerd zijn (FORBIDDEN `TOTP_PENDING`). UNAUTHORIZED
     * `INVALID_CREDENTIALS` (huidig wachtwoord fout), BAD_REQUEST `PASSWORD_UNCHANGED` / `PASSWORD_CHANGE_NOT_REQUIRED`.
     * Roteert het sessietoken en beëindigt de andere sessies.
     */
    changeRequiredPassword: mutation("pending", z.object({ currentPassword: z.string().min(1).max(200), newPassword: s.LoginPassword }), s.Ok),
  },

  /**
   * Installatiewizard (/setup). In setup-modus (state ≠ complete) zijn alleen `setup.*` en `auth.*` bereikbaar,
   * behalve voor een volledige admin (in_progress). Zie packages/api/setup-schemas.ts voor de fouten.
   */
  setup: {
    /** Openbaar: staat van de wizard, of Discord-login bruikbaar is en welke functies aan staan. */
    status: query("public", none, s.SetupStatus),
    /**
     * Setup-code uit de installatie (panel-log / install.sh). Goed → cookie `panel_setup` (2 uur). Alleen in
     * state needs_admin (anders FORBIDDEN `SETUP_COMPLETE`); fout → BAD_REQUEST `INVALID_SETUP_CODE`;
     * te vaak fout (per IP en globaal) → TOO_MANY_REQUESTS `TOO_MANY_ATTEMPTS`.
     */
    verifyCode: mutation("public", z.object({ code: s.SetupCode }), s.Ok),
    /** Nieuw TOTP-secret voor de nog aan te maken admin (vereist het setup-cookie: anders FORBIDDEN `SETUP_CODE_REQUIRED`). */
    adminTotp: mutation("public", none, z.object({ secret: z.string(), otpauthUrl: z.string() })),
    /**
     * Maakt de eerste admin (gebruikersnaam + wachtwoord + TOTP verplicht, `is_admin`), logt hem in (geverifieerde
     * sessie) en geeft de herstelcodes. Vereist het setup-cookie en een geldige TOTP-code voor het secret uit adminTotp.
     * `ownerDiscordId` (verplicht) wordt de eigenaar: in `admin_discord_ids`, setting `owner_discord_id` (geldt als
     * OWNER_DISCORD_ID leeg is) en als discord_id van dit account, zodat Discord-login hetzelfde account opent.
     * Heeft een ander account dat Discord-ID al → CONFLICT `DISCORD_ID_TAKEN`.
     */
    createAdmin: mutation("public", z.object({ username: s.LoginUsername, password: s.LoginPassword, code: z.string().regex(/^\d{6}$/), ownerDiscordId: s.SetupDiscordId }), s.RecoveryCodes),
    /** Wizard afronden: setup_completed = true, setup-code vervalt, /setup wordt 404. */
    complete: mutation("admin", none, s.Ok),
  },

  account: {
    get: query("user", none, s.Me),
    /** Start 2FA-instelling: geeft een nieuw secret (nog niet actief). */
    totpSetup: mutation("user", none, z.object({ secret: z.string(), otpauthUrl: z.string() })),
    /** Bevestigt met een code; daarna is TOTP aan en deze sessie geverifieerd. */
    /** Geeft 10 herstelcodes terug die maar één keer getoond worden. */
    totpEnable: mutation("user", z.object({ code: z.string().regex(/^\d{6}$/) }), s.RecoveryCodes.extend({ ok: z.literal(true) })),
    recoveryCodesStatus: query("user", none, s.RecoveryStatus),
    /** Vervangt alle herstelcodes; vereist een geldige TOTP-code. */
    regenerateRecoveryCodes: mutation("user", z.object({ code: z.string().regex(/^\d{6}$/) }), s.RecoveryCodes),
    sessions: query("user", none, z.array(s.SessionInfo)),
    revokeSession: mutation("user", z.object({ id: z.string().uuid() }), s.Ok),
    /** Alle sessies behalve de huidige. */
    revokeOtherSessions: mutation("user", none, z.object({ revoked: z.number().int() })),
    totpDisable: mutation("user", z.object({ code: z.string().regex(/^\d{6}$/) }), s.Ok),
    apiKeys: query("user", none, z.array(s.ApiKey)),
    /** `key` is de volledige sleutel en wordt maar één keer getoond. */
    createApiKey: mutation(
      "user",
      z.object({
        name: z.string().min(1).max(100),
        permissions: z.array(s.Permission),
        expiresAt: z.date().nullable(),
        /** Alleen deze servers (moeten bereikbaar zijn voor de gebruiker, anders FORBIDDEN); leeg = alle. */
        serverUuids: z.array(s.Uuid).max(100).default([]),
      }),
      z.object({ key: z.string(), apiKey: s.ApiKey }),
    ),
    revokeApiKey: mutation("user", byId, s.Ok),
    setSftpPassword: mutation("user", server.extend({ password: z.string().min(12).max(200) }), s.Ok),
    /** Status van de eigen backup-login (gebruikersnaam + wachtwoord). */
    passwordLogin: query("user", none, s.PasswordLoginStatus),
    /**
     * Aanzetten of naam/wachtwoord wijzigen. Met TOTP aan is `code` verplicht (BAD_REQUEST `INVALID_CODE`).
     * CONFLICT `USERNAME_TAKEN`; FORBIDDEN voor het noodaccount. Andere sessies blijven; API-sleutels niet toegestaan.
     */
    setPasswordLogin: mutation("user", z.object({ username: s.LoginUsername, password: s.LoginPassword, code: z.string().regex(/^\d{6}$/).optional() }), s.PasswordLoginStatus),
    /** Uitzetten: naam en wachtwoord worden gewist. */
    disablePasswordLogin: mutation("user", none, s.PasswordLoginStatus),
    /** Inlogmethoden (Discord, wachtwoord, passkeys) en de vraag na het inloggen om de andere methode te koppelen. */
    loginMethods: query("user", none, s.LoginMethods),
    /**
     * Start "Discord koppelen": geeft de Discord-autorisatie-URL met een eenmalige state (`purpose=link`, 10 minuten,
     * gebonden aan deze sessie; ook als cookie). De callback /api/auth/discord/callback koppelt het Discord-ID dan aan
     * deze gebruiker in plaats van in te loggen, en stuurt door naar `/account?discordLink=<uitslag>`.
     * Met TOTP aan is `code` verplicht (BAD_REQUEST `INVALID_CODE`). PRECONDITION_FAILED `DISCORD_NOT_CONFIGURED`,
     * CONFLICT `DISCORD_LINK_EXISTS` (al gekoppeld), FORBIDDEN `EMERGENCY_ACCOUNT`. Geen API-sleutels.
     */
    discordLinkUrl: mutation("user", z.object({ code: z.string().regex(/^\d{6}$/).optional() }), z.object({ url: z.string() })),
    /**
     * Discord ontkoppelen; alleen als er een wachtwoord of passkey overblijft. FORBIDDEN `LAST_LOGIN_METHOD`,
     * `OWNER_DISCORD`, `DISCORD_GRANTS_ADMIN`; BAD_REQUEST `NOT_LINKED`. Geen API-sleutels.
     */
    unlinkDiscord: mutation("user", none, s.LoginMethods),
    /** De vraag na het inloggen wegklikken: `forever: false` = "Later" (deze sessie), `true` = "Niet meer vragen" (alle apparaten). */
    dismissLoginPrompt: mutation("user", z.object({ forever: z.boolean() }), s.Ok),
    /** Eigen passkeys (WebAuthn). Geen API-sleutels; niet voor het noodaccount (FORBIDDEN `EMERGENCY_ACCOUNT`). */
    passkeys: {
      list: query("user", none, z.array(s.Passkey)),
      /** Opties voor navigator.credentials.create (challenge 5 min, eenmalig). Max 20 per gebruiker (CONFLICT `TOO_MANY_PASSKEYS`). */
      registerOptions: mutation("user", none, s.PasskeyOptions),
      /** BAD_REQUEST `INVALID_PASSKEY` bij een ongeldige of verlopen registratie; CONFLICT `PASSKEY_EXISTS`. */
      register: mutation("user", z.object({ name: s.PasskeyName, response: s.PasskeyResponse }), s.Passkey),
      rename: mutation("user", byId.extend({ name: s.PasskeyName }), s.Passkey),
      delete: mutation("user", byId, s.Ok),
    },
    /**
     * Rondleiding bij het eerste gebruik: wat deze gebruiker per deel (Panel/Beheer) gezien heeft. Ontbreekt een deel,
     * dan heeft hij het nooit gezien. Per gebruiker in de database, dus op elk apparaat hetzelfde.
     */
    tours: query("user", none, z.array(s.TourProgress)),
    /**
     * Doorlopen of overgeslagen tot en met `version` (nooit lager dan wat er al staat). Deel `admin` alleen voor
     * admins (FORBIDDEN `NOT_ADMIN`). Geen API-sleutels (FORBIDDEN `NOT_WITH_API_KEY`).
     */
    saveTour: mutation("user", z.object({ tour: s.TourId, version: z.number().int().min(1).max(1000), status: s.TourStatus }), s.TourProgress),
    /** "Rondleiding opnieuw": wist de stand van één deel, of zonder `tour` van beide. Geen API-sleutels. */
    resetTour: mutation("user", z.object({ tour: s.TourId.optional() }), s.Ok),
    /** Eigen quotum met verbruik en keuzelijsten; null = geen quotum (kan zelf geen servers maken). */
    quota: query("user", none, s.QuotaOverview.nullable()),
    /** Eigen Discord-webhook voor meldingen (nooit de volledige URL terug). */
    webhook: query("user", none, s.WebhookStatus),
    /** `url: null` verwijdert de webhook. Ongeldige URL → BAD_REQUEST. */
    setWebhook: mutation("user", z.object({ url: s.WebhookUrl.nullable() }), s.WebhookStatus),
    /** Stuurt een testbericht; mislukt het, dan BAD_REQUEST met message `WEBHOOK_FAILED`. */
    testWebhook: mutation("user", none, s.Ok),
    /** Kanalen per gebeurtenis, e-mailstatus en wat er beschikbaar is. */
    notificationSettings: query("user", none, s.NotificationSettings),
    /** Alleen de meegegeven gebeurtenissen veranderen. Admin-gebeurtenissen voor niet-admins worden genegeerd. `push` weggelaten = ongewijzigd. */
    setNotificationPrefs: mutation("user", z.object({ prefs: z.partialRecord(s.NotificationEvent, s.ChannelPrefs.extend({ push: z.boolean().optional() })) }), s.NotificationSettings),
    /**
     * E-mailadres zetten: stuurt een verificatielink (24 uur geldig); het adres wordt pas gebruikt na de klik.
     * `email: null` verwijdert het adres. PRECONDITION_FAILED `SMTP_NOT_CONFIGURED`, TOO_MANY_REQUESTS `RATE_LIMITED`.
     */
    setEmail: mutation("user", z.object({ email: s.EmailAddress.nullable() }), s.EmailStatus),
    resendEmailVerification: mutation("user", none, s.Ok),
    /** Testmail naar het geverifieerde adres; PRECONDITION_FAILED `EMAIL_NOT_VERIFIED`, BAD_REQUEST `EMAIL_FAILED`. */
    testEmail: mutation("user", none, s.Ok),
    /**
     * Web Push (PWA): apparaten van de gebruiker. Het kanaal `push` in de voorkeuren gaat naar al deze apparaten.
     * Geen API-sleutels (FORBIDDEN `NOT_WITH_API_KEY`).
     */
    push: {
      /** Publieke VAPID-sleutel en de aangemelde apparaten. */
      config: query("user", none, s.PushConfig),
      /** Aanmelden (of bijwerken, zelfde eindpunt). Max 20 per gebruiker (CONFLICT `TOO_MANY_DEVICES`). Een eindpunt van een andere gebruiker wordt overgenomen. */
      subscribe: mutation("user", s.PushSubscriptionInput, s.PushDevice),
      /** Afmelden op id of eindpunt (eigen apparaten; onbekend = ok). */
      unsubscribe: mutation("user", z.object({ id: s.Id.optional(), endpoint: z.string().max(2000).optional() }), s.Ok),
      /** Testmelding naar alle eigen apparaten. PRECONDITION_FAILED `NO_PUSH_DEVICES`. */
      test: mutation("user", none, s.PushTestResult),
    },
  },

  /**
   * Zoeken voor het commandopalet (Ctrl/Cmd+K): servers, websites, databases, domeinen, mailboxen en (admins) gebruikers,
   * alleen wat de gebruiker mag zien; elke hit met zijn rechten op de server. Pagina's en acties zitten in de UI.
   */
  search: {
    global: query("user", s.SearchInput, s.SearchResults),
  },

  /** Verbruiksoverzicht (CPU, RAM, schijf, backupopslag) van de eigen servers, met trends uit de verbruiksgeschiedenis. */
  usage: {
    mine: query("user", z.object({ range: s.UsageRange.default("7d") }), s.UsageReport),
  },

  /** Meldingen in het panel (bel in de kopbalk). Alleen eigen meldingen. */
  inbox: {
    list: query("user", s.PageInput.extend({ unreadOnly: z.boolean().default(false) }), s.page(s.InboxItem)),
    unreadCount: query("user", none, z.object({ count: z.number().int() })),
    /** `ids` weggelaten = alles gelezen. */
    markRead: mutation("user", z.object({ ids: z.array(s.Id).max(200).optional() }), s.Ok),
  },

  /**
   * Openbare statuspagina's op /status/<slug>. Een `server`-pagina hoort bij één server (eigenaar zet hem aan
   * in de serverinstellingen); een `network`-pagina bundelt meerdere eigen servers. Alleen eigen servers
   * (FORBIDDEN anders); slug bezet → CONFLICT `SLUG_TAKEN`.
   */
  statusPages: {
    list: query("user", none, z.array(s.StatusPage)),
    create: mutation("user", s.StatusPageInput, s.StatusPage),
    update: mutation("user", byId.extend(s.StatusPageInput.shape), s.StatusPage),
    delete: mutation("user", byId, s.Ok),
    /** Eigen servers die op een netwerkpagina kunnen. */
    candidates: query("user", none, z.array(s.StatusCandidate)),
    /** Statuspagina van één server (eigenaar of admin); null = nog nooit aangezet. */
    serverPage: query("user", server, s.StatusPage.nullable()),
    setServerPage: mutation(
      "user",
      server.extend({ enabled: z.boolean(), slug: s.StatusSlug, title: z.string().trim().min(1).max(100).optional(), showAddress: z.boolean(), showPlayers: z.boolean() }),
      s.StatusPage,
    ),
    /** Zonder login; gecachet (30 s). Uit of onbekend → NOT_FOUND. */
    public: query("public", z.object({ slug: z.string().max(64) }), s.PublicStatus),
  },

  /**
   * Uptime-checks van buitenaf (docs/monitoring.md). Alleen eigen servers: zien met elke toegang tot de server, beheren
   * als eigenaar (of admin). Het doel is altijd een domein of allocation van die server (nooit een vrije URL/host):
   * BAD_REQUEST `UPTIME_TARGET_INVALID` anders, CONFLICT `UPTIME_CHECK_EXISTS` als er al een check voor is.
   */
  uptime: {
    /** Zonder `uuid`: alle checks van servers waar de gebruiker toegang toe heeft. */
    list: query("user", z.object({ uuid: s.Uuid.optional() }), z.array(s.UptimeCheck)),
    targets: query("user", server, s.UptimeTargets),
    create: mutation("user", s.UptimeCreateInput, s.UptimeCheck),
    update: mutation("user", s.UptimeUpdateInput, s.UptimeCheck),
    /** Een automatische check (site met domein) wordt alleen uitgezet, niet verwijderd. */
    delete: mutation("user", byId, s.Ok),
    history: query("user", byId.extend({ range: s.UptimeRange.default("24h") }), s.UptimeHistory),
    /** Nu controleren; TOO_MANY_REQUESTS binnen 30 s na de vorige check. */
    checkNow: mutation("user", byId, s.UptimeCheck),
  },

  servers: {
    /**
     * Eigen servers plus servers waar je subuser bent. Met `all: true` geeft het voor een volledige
     * admin (TOTP geverifieerd, geen API-sleutel) alle servers in de gebruikersweergave; anders FORBIDDEN NOT_ADMIN.
     */
    list: query("user", z.object({ all: z.boolean().optional() }).optional(), z.array(s.ServerSummary)),
    get: query("user", server, s.ServerDetail),
    /** Momentopname; live stats gaan via de websocket. Vereist console.read. */
    stats: query("user", server, s.Stats.nullable()),
    /**
     * Verbruiksgeschiedenis (het panel meet elke minuut; bewaard: 1 min 24 u, 15 min 7 d, 1 u 30 d).
     * Stappen: 1h = 1 min, 24h = 5 min, 7d = 30 min, 30d = 2 u. Vereist console.read.
     */
    statsHistory: query("user", server.extend({ range: s.StatsRange }), s.StatsHistory),
    /**
     * Sparklines voor de serverkaarten, in één aanroep. Servers zonder console.read (of onbekend)
     * ontbreken in het resultaat in plaats van een fout te geven.
     */
    statsSparklines: query("user", z.object({ uuids: z.array(s.Uuid).max(200) }), z.record(z.string(), s.StatsSparkline)),
    /** Vereist power. */
    power: mutation("user", server.extend({ action: s.PowerAction }), s.Ok),
    /** Vereist console.write. */
    sendCommand: mutation("user", server.extend({ command: z.string().min(1).max(2000) }), s.Ok),
    /** JWT (10 min) voor wss://$NODE_DOMAIN/api/servers/{uuid}/ws. Vereist console.read. */
    consoleToken: mutation("user", server, s.ConsoleToken),
    /**
     * Eenmalige JWT (10 min) voor de webterminal (wss://<node>/api/servers/{uuid}/terminal). Vereist `terminal`;
     * FORBIDDEN `TERMINAL_DISABLED` als de admin het globaal of voor deze server uitzette, `SUSPENDED` bij opschorting.
     * `refresh: true` = nieuw token voor een open sessie (geen nieuwe regel in het activiteitenlog).
     */
    terminalToken: mutation("user", server.extend({ refresh: z.boolean().default(false) }), s.TerminalToken),
    /**
     * Zelf een server maken binnen het eigen quotum (FORBIDDEN `NO_QUOTA`, PRECONDITION_FAILED
     * `QUOTA_EXCEEDED: <resource>`, `TEMPLATE_NOT_ALLOWED`, `NODE_NOT_ALLOWED`, `NO_FREE_ALLOCATIONS`).
     * Atomair: parallelle aanroepen kunnen het quotum niet overschrijden. Het panel kiest de eerste vrije poort(en)
     * op de node; `ports` (standaard 1) geldt alleen voor game-servers.
     */
    create: mutation(
      "user",
      z.object({
        name: z.string().min(1).max(100),
        templateId: s.Id,
        nodeId: s.Id,
        limits: s.OwnLimits,
        ports: z.number().int().min(1).max(100).default(1),
        variables: z.record(z.string(), z.string()).default({}),
      }),
      s.ServerDetail,
    ),
    /** Eigenaar met quotum: limieten wijzigen binnen het quotum (admin: gebruik admin.servers.updateLimits). */
    updateOwnLimits: mutation("user", server.extend({ limits: s.OwnLimits }), s.Ok),
    /** Eigenaar: verwijdert de server; `confirmName` moet exact de servernaam zijn. */
    deleteOwn: mutation("user", server.extend({ confirmName: z.string() }), s.Ok),
    /** Eigenaar of admin. */
    rename: mutation("user", server.extend({ name: z.string().min(1).max(100) }), s.Ok),
    /** Eigenaar of admin; gebruikers alleen userEditable, admins alle-variabelen. Effect bij de volgende start. */
    updateVariables: mutation("user", server.extend({ variables: z.record(z.string(), z.string()) }), s.Ok),
    /** Eigenaar of admin. Wist de data niet, draait het install-script opnieuw. */
    reinstall: mutation("user", server, s.Ok),
    /** Eigenaar of admin. Slaapstand: stoppen na idleMinutes zonder spelers, starten bij een verbindingspoging. */
    /** Webhook en auto-restart van een server. Alleen eigenaar (of volledige admin). */
    notifications: query("user", server, s.ServerNotifications),
    /** `webhookUrl`: weggelaten = ongewijzigd, `null` = verwijderen. */
    updateNotifications: mutation(
      "user",
      server.extend({ webhookUrl: s.WebhookUrl.nullable().optional(), autoRestart: z.boolean(), autoRestartMax: z.number().int().min(1).max(20) }),
      s.ServerNotifications,
    ),
    testWebhook: mutation("user", server, s.Ok),
    updateSleep: mutation("user", server.extend({ enabled: z.boolean(), idleMinutes: z.number().int().min(1).max(1440) }), s.Ok),
    /**
     * Eigenaar of admin: beleid voor image-updates. `auto` = de daemon maakt de container op een rustig
     * moment opnieuw aan (gestopt/slapend: bij de volgende start; draaiend: in het onderhoudsvenster, met
     * een waarschuwing een minuut ervoor); `notify` = alleen melden + "Nu bijwerken"; `off`; null = globale
     * standaard. Als de nieuwe image een herinstallatie vereist (andere PHP-minor) wordt altijd alleen gemeld.
     */
    updateImagePolicy: mutation("user", server.extend({ policy: s.ImagePolicy.nullable() }), s.Ok),
    /** Eigenaar of admin: haalt de image nu op en maakt de container opnieuw aan (herstart een draaiende server). */
    updateImageNow: mutation("user", server, s.Ok),
    activity: query("user", server.extend(s.PageInput.shape), s.page(s.ActivityEntry)),
    /**
     * Bereikbaarheid van de poorten (allocations) van buitenaf: laatste uitkomst uit de cache (paar minuten), null = nog
     * niet getest. Leesbaar voor wie de server mag zien.
     */
    portCheck: query("user", server, s.PortCheckResult.nullable()),
    /** Probleemhulp: herkende oorzaken van de laatste crash (recht `console.read`). */
    problems: query("user", server, s.ServerProblems),
    /**
     * Nu testen (TCP-connect, UDP best effort): vanaf het panel, of vanaf een andere online node als panel en node
     * dezelfde host of hetzelfde publieke IP hebben. Binnen 20 s na de vorige test komt de gecachete uitkomst terug.
     * Het panel test ook zelf na elke start (status online). Leesbaar voor wie de server mag zien.
     */
    checkPorts: mutation("user", server, s.PortCheckResult),
    /** Bedrock (Geyser): huidige stand en vrije poorten. Paper/Folia/Velocity; leesbaar voor wie de server mag zien. */
    bedrock: query("user", server, s.BedrockStatus),
    /**
     * Eigenaar of admin. Aan: installeert Geyser + Floodgate (officiële GeyserMC-download-API, sha256 gecontroleerd),
     * koppelt een UDP-allocation (`allocationId`, anders 19132 of de eerste vrije op het IP van de primaire poort)
     * en schrijft de Geyser-config; op een Velocity-netwerk ook Floodgate + key.pem op de backends.
     * Uit: verwijdert de plugins en geeft de poort vrij. `restart` herstart de betrokken servers die draaien.
     */
    setBedrock: mutation("user", server.extend({ enabled: z.boolean(), allocationId: s.Id.optional(), restart: z.boolean().default(false) }), s.BedrockStatus),
    /** Proxy-server (Velocity), eigenaar of admin: eigen game-servers (admin: alle) op dezelfde node die als backend kunnen. */
    networkCandidates: query("user", server, z.array(s.NetworkCandidate)),
    /**
     * Proxy-server, eigenaar of admin. Zet het netwerk in één keer goed: forwarding-secret, velocity.toml
     * (`[servers]`, `try`, modern forwarding) en VELOCITY_FORWARDING/VELOCITY_SECRET op de backends
     * (verwijderde leden worden teruggezet), en herstart de betrokken servers als `restart`. `members`
     * op volgorde van `try`; precies één `isDefault` (komt vooraan), leeg = netwerk leegmaken.
     * `forcedHosts`: `[forced-hosts]` in velocity.toml (uniek, alleen leden als backend; `try` blijft de standaard).
     * Weggelaten = de bestaande houden (behalve die van verwijderde leden).
     */
    updateNetwork: mutation(
      "user",
      server.extend({
        members: z.array(z.object({ serverUuid: s.Uuid, name: s.NetworkName, isDefault: z.boolean() })).max(50),
        forcedHosts: z.array(s.ForcedHost).max(100).optional(),
        restart: z.boolean().default(true),
      }),
      s.NetworkUpdateResult,
    ),
    /** Dupliceren: wat de kopie krijgt en wat kan (eigenaar of volledige admin, geen API-sleutel). */
    cloneOptions: query("user", server, s.CloneOptions),
    /**
     * Server dupliceren (eigenaar of volledige admin, geen API-sleutel): nieuwe server met dezelfde template,
     * variabelen en limieten, nieuwe poorten (game) en zonder domeinen (web; optioneel `domain`), en een kopie
     * van de bestanden (zelfde node: lokaal in de daemon; andere node: via het panel, zoals verplaatsen).
     * Een draaiende bron blijft draaien (Minecraft: save-off tijdens het kopiëren). Loopt op de achtergrond;
     * `cloneJob` geeft de voortgang. Gebruikers: binnen hun quotum (FORBIDDEN `NO_QUOTA`, PRECONDITION_FAILED
     * `QUOTA_EXCEEDED: <resource>`, `NO_FREE_ALLOCATIONS`); alleen admins kiezen `ownerId`/`nodeId`/`allocationIds`
     * (anders FORBIDDEN `ADMIN_ONLY`). Eén kopie tegelijk per bron (CONFLICT `CLONE_IN_PROGRESS`).
     * Gekopieerde databases krijgen een nieuwe naam en gebruiker; configbestanden worden NIET aangepast.
     */
    clone: mutation("user", server.extend(s.CloneInput.shape), s.CloneJob),
    /** Voortgang; wie de bron of het doel mag beheren. */
    cloneJob: query("user", byId, s.CloneJob),
    /** Kopieeropdrachten waar deze server bron of doel van is (nieuwste eerst, max 10). */
    clones: query("user", server, z.array(s.CloneJob)),
    /** Lopende kopie afbreken; de half gemaakte server en databases worden verwijderd. CONFLICT `CLONE_NOT_RUNNING`. */
    cancelClone: mutation("user", byId, s.Ok),
    /** Verbruiksalarmen van de server (eigenaar of volledige admin). */
    alarms: query("user", server, s.ServerAlarms),
    /** `config: null` = de standaard van de admin gebruiken. `notifyOffline` = crashmelding aan/uit. */
    updateAlarms: mutation("user", server.extend({ config: s.AlarmConfig.nullable(), notifyOffline: z.boolean() }), s.ServerAlarms),
  },

  files: {
    list: query("user", serverPath, z.array(s.FileEntry)), // files.read
    read: query("user", serverPath, z.object({ content: z.string(), size: z.number() })), // files.read, max 5 MB tekst
    write: mutation("user", serverPath.extend({ content: z.string() }), s.Ok), // files.write
    mkdir: mutation("user", serverPath, s.Ok),
    rename: mutation("user", server.extend({ from: s.FilePath, to: s.FilePath }), s.Ok),
    delete: mutation("user", server.extend({ paths: z.array(s.FilePath).min(1) }), s.Ok),
    compress: mutation("user", server.extend({ root: s.FilePath, paths: z.array(s.FilePath).min(1) }), z.object({ archive: s.FileEntry })),
    decompress: mutation("user", serverPath, s.Ok),
    /** Directe upload-URL naar de daemon (JWT met files.write erin). */
    uploadUrl: mutation("user", server.extend({ directory: s.FilePath }), s.SignedUrl),
    downloadUrl: mutation("user", serverPath, s.SignedUrl),
    /** Recursief zoeken onder path: op naam (deel of glob) of met content op inhoud (tekst tot 1 MB). files.read. */
    search: query(
      "user",
      server.extend({
        path: s.FilePath.default("/"),
        query: z.string().trim().min(1).max(200),
        content: z.boolean().default(false),
        limit: z.number().int().min(1).max(1000).default(200),
      }),
      s.FileSearchResult,
    ),
    /** Rechten zetten (files.write). mode voor bestanden, dirMode (standaard mode) voor mappen; symlinks worden overgeslagen. */
    chmod: mutation(
      "user",
      server.extend({
        paths: z.array(s.FilePath).min(1).max(1000),
        mode: s.FileMode,
        dirMode: s.FileMode.optional(),
        recursive: z.boolean().default(false),
        allowSpecial: z.boolean().default(false),
      }),
      z.object({ changed: z.number().int() }),
    ),
    /** Items naar een andere map verplaatsen (files.write); bestaat de naam daar al, dan CONFLICT (de eerdere zijn dan al verplaatst). */
    move: mutation("user", server.extend({ paths: z.array(s.FilePath).min(1).max(1000), destination: s.FilePath }), s.Ok),
    /** Eenmalige URL die root + paths als zip of tar.gz streamt (files.read). paths ["/"] = alles. */
    archiveUrl: mutation(
      "user",
      server.extend({ root: s.FilePath, paths: z.array(s.FilePath).min(1).max(100), format: s.ArchiveFormat.default("zip") }),
      s.SignedUrl,
    ),
    sftpDetails: query("user", server, z.object({ host: z.string(), port: z.number().int(), username: z.string() })),
  },

  /**
   * Minecraft: plugins (Paper/Folia/Velocity) en mods (Fabric) via Modrinth en Hangar, modpacks en versiekiezer.
   * Lezen vereist files.read, wijzigen files.write. Downloads gebeuren in het panel (hash-controle, host-allowlist);
   * het bestand gaat via de daemon-bestands-API naar `plugins/` of `mods/`.
   */
  content: {
    info: query("user", server, s.ContentInfo),
    search: query("user", server.extend({ source: s.ContentSource, query: z.string().max(100).default(""), offset: z.number().int().min(0).max(10000).default(0), /** Zoek modpacks (Modrinth of CurseForge, alleen Fabric) in plaats van mods/plugins. */ modpacks: z.boolean().default(false) }), s.ContentSearchResult),
    /** Nieuwste compatibele versie van het project (of `versionId`) plus verplichte afhankelijkheden. */
    resolve: query("user", server.extend({ source: s.ContentSource, projectId: z.string().min(1).max(100), versionId: z.string().min(1).max(100).optional() }), s.ContentResolved),
    /** Installeert (optioneel met verplichte afhankelijkheden) en geeft alle nieuw geïnstalleerde items terug. */
    install: mutation(
      "user",
      server.extend({ source: s.ContentSource, projectId: z.string().min(1).max(100), versionId: z.string().min(1).max(100).optional(), withDependencies: z.boolean().default(false) }),
      z.array(s.InstalledContent),
    ),
    list: query("user", server, z.array(s.InstalledContent)),
    /** Zoekt per geïnstalleerd item een nieuwere compatibele versie (netwerk, dus apart van `list`). */
    checkUpdates: query("user", server, z.array(s.ContentUpdate)),
    /** Vervangt het bestand door de nieuwste compatibele versie. */
    update: mutation("user", server.extend({ id: s.Id }), s.InstalledContent),
    /** Verwijdert het bestand en het record. */
    uninstall: mutation("user", server.extend({ id: s.Id }), s.Ok),
    /**
     * Fabric: modpack importeren (.mrpack of CurseForge, zie ModpackSource). Zet MINECRAFT_VERSION/LOADER_VERSION; `reinstall`
     * draait het install-script. CurseForge-mods die niet via de API te downloaden zijn staan in `notDownloadable`.
     * Bron `curseforge` zonder API-sleutel: PRECONDITION_FAILED `CURSEFORGE_DISABLED`. Mod/plugin zonder API-download:
     * BAD_REQUEST `EXTERNAL_DOWNLOAD_ONLY`.
     */
    importModpack: mutation("user", server.extend({ source: s.ModpackSource, reinstall: z.boolean().default(true) }), s.ModpackResult),
    /** Versiekiezer; `minecraftVersion` bepaalt de builds (Paper/Folia/Velocity). Eigenaar of admin. */
    versionOptions: query("user", server.extend({ minecraftVersion: z.string().max(40).optional() }), s.VersionOptions),
    /**
     * Wizard "Nieuwe Minecraft-server": dezelfde versiekiezer vóór de server bestaat, voor een template. Admins: elke
     * template; anderen alleen templates uit hun quotum (FORBIDDEN `NO_QUOTA` / `TEMPLATE_NOT_ALLOWED`). Andere
     * templates dan Paper/Folia/Velocity/Fabric geven een lege kiezer.
     */
    templateVersions: query("user", z.object({ templateId: s.Id, minecraftVersion: z.string().max(40).optional() }), s.VersionOptions),
    /**
     * Wizard: modpacks zoeken (Fabric) vóór de server bestaat, voor wie servers mag aanmaken (admin of quotum, anders
     * FORBIDDEN `NO_QUOTA`). CurseForge zonder API-sleutel: PRECONDITION_FAILED `CURSEFORGE_DISABLED`. Importeren gaat
     * daarna met `importModpack` op de nieuwe server.
     */
    searchModpacks: query("user", z.object({ source: s.ModpackSearchSource, query: z.string().max(100).default(""), offset: z.number().int().min(0).max(10000).default(0) }), s.ContentSearchResult),
  },

  /**
   * Minecraft-spelers (Paper/Folia/Fabric/generiek Java; Velocity alleen `online`). Lezen: players.read, wijzigen: players.manage.
   * Draaiende server (`online`): consolecommando's (`whitelist add`, `op`, `ban`, …; Floodgate-namen via `fwhitelist`).
   * Gestopt/slapend: direct in whitelist.json/ops.json/banned-*.json en server.properties (`white-list`), met de UUID uit
   * usercache.json, Mojang (online-mode) of afgeleid (`OfflinePlayer:<naam>`, offline-mode). Starten/stoppen: CONFLICT `SERVER_BUSY`.
   * Fouten: BAD_REQUEST `INVALID_PLAYER_NAME`, `BEDROCK_NOT_AVAILABLE` (geen Floodgate), `NOT_SUPPORTED` (proxy/geen Minecraft),
   * `IP_REQUIRED` (ban-ip op een gestopte server); PRECONDITION_FAILED `SERVER_NOT_RUNNING` (kick), `PLAYER_NOT_FOUND`, `BEDROCK_PLAYER_UNKNOWN`.
   */
  players: {
    info: query("user", server, pl.PlayersInfo),
    /** Live: ping-sample als die compleet is, anders `list uuids` (Velocity: `glist all`) op de console; 5 s gecachet. */
    online: query("user", server, pl.PlayersOnline),
    /** Voert de actie uit en geeft de nieuwe stand terug. */
    manage: mutation("user", server.extend({ op: pl.PlayerOp }), pl.PlayersInfo),
  },

  /**
   * Speleractiviteit (tab Activiteit). Vereist players.read. Servers zonder player_events in de template geven
   * `tracked: false` en lege gegevens. Bewaard: PLAYER_ACTIVITY_RETENTION_DAYS (90 dagen).
   */
  playerActivity: {
    /** Sessies en servergebeurtenissen (start/stop/crash/sleep/wake) in een dag of week tot `end`. */
    timeline: query("user", pa.TimelineInput, pa.ActivityTimeline),
    /** Per speler: speeltijd, sessies, eerst/laatst gezien in de laatste `days` dagen (max 500, laatst gezien eerst). */
    players: query("user", pa.PlayersInput, pa.ActivityPlayers),
    /** Piekuren: gemiddeld aantal spelers per weekdag × uur (Europe/Amsterdam) over de laatste `days` dagen. */
    heatmap: query("user", pa.HeatmapInput, pa.ActivityHeatmap),
    /** Open sessies (wie nu online is, sinds wanneer). */
    current: query("user", server, pa.ActivityCurrent),
  },

  domains: {
    list: query("user", server, z.array(s.Domain)),
    add: mutation(
      "user",
      server.extend({
        hostname: s.Hostname,
        protocol: z.enum(["http", "minecraft"]).default("http"),
        targetPort: z.number().int().min(1).max(65535).nullable().default(null),
        redirectTo: s.Hostname.nullable().default(null),
        wildcard: z.boolean().default(false),
        dnsProviderId: s.Id.nullable().default(null),
      }),
      s.Domain,
    ),
    update: mutation("user", byId.extend({ targetPort: z.number().int().nullable(), redirectTo: s.Hostname.nullable() }), s.Domain),
    remove: mutation("user", byId, s.Ok),
    /** DNS-lookup via 1.1.1.1 en 8.8.8.8, met providerherkenning. */
    check: mutation("user", byId, s.DnsCheck),
    /** Laatste check zonder opnieuw te zoeken. */
    lastCheck: query("user", byId, s.DnsCheck.nullable()),
    /** Zet de records via de gekoppelde DNS-provider (Cloudflare). */
    applyDns: mutation("user", byId, s.DnsCheck),
    /** Voor het domeinscherm: het IP waar records naar moeten wijzen. */
    /**
     * ip: waar HTTP(S)-domeinen naar wijzen (bij een node achter een HTTP(S)-relay het IP van de relay-node).
     * gameIp: waar Minecraft-domeinen (A + SRV) naar wijzen: altijd de node zelf. relayFqdn: de relay-node, anders null.
     */
    target: query("user", server, z.object({ ip: z.string(), nodeFqdn: z.string(), gameIp: z.string().optional(), relayFqdn: z.string().nullable().optional() })),
    // ---- domeinverificatie ----
    /**
     * Controleert het TXT-record (`Domain.verification`); klopt het, dan verifiedAt = nu, route via de daemon en
     * ook de ongeverifieerde hostnamen van dezelfde eigenaar onder deze naam. Klopt het niet, dan blijft het domein
     * ongeverifieerd met `verification.status` missing/wrong (geen fout). `force` (alleen volledige admin, anders
     * FORBIDDEN `ADMIN_ONLY`) markeert zonder DNS-controle. Al geverifieerd → ongewijzigd terug.
     * Zolang een domein ongeverifieerd is: `applyDns` → PRECONDITION_FAILED `DOMAIN_UNVERIFIED`.
     */
    verify: mutation("user", byId.extend({ force: z.boolean().default(false) }), s.Domain),
    /**
     * De TXT-waarde (`bssg-verify=<token>`) van de eigenaar van deze server, ook vóór het toevoegen te zetten.
     * Zo kan de echte eigenaar een domein overnemen dat een ander ongeverifieerd heeft toegevoegd.
     */
    verificationValue: query("user", server, z.object({ value: z.string() })),
  },

  /**
   * Eigen DNS (docs/dns.md): zones en records op de eigen nameservers (PowerDNS op de panelmachine plus de secundaires).
   * Alles behalve `status` geeft PRECONDITION_FAILED `DNS_DISABLED` als de DNS-server uit staat. Rechten per zone: zie
   * DnsZoneRole in dns-schemas.ts (eigenaar, subuser met domain.manage, maildomeinbeheerder met `dns`, admin). Elke
   * mutatie komt in het activiteitenlog (`dns.zone.<actie>`, `dns.record.<actie>`, met dns_zone_id).
   */
  dns: {
    status: query("user", none, s.DnsServiceStatus),
    zones: {
      /** Zones waar de aanroeper een rol op heeft (admin: alle). */
      list: query("user", none, z.array(s.DnsZone)),
      /**
       * Nieuwe zone. Eigendom: admin (ook voor een ander met `ownerUserId`), al gedekt door een geverifieerd domein of
       * maildomein van de eigenaar, of het TXT-record `_bssg-verify.<zone>` staat er al; anders `pending_verification`
       * (nog niet op de nameservers) tot `verify`. CONFLICT `DNS_ZONE_TAKEN` als een ander hem geverifieerd heeft; een
       * ongeverifieerde claim van een ander wijkt voor wie het bewijs levert (zoals bij domeinen). FORBIDDEN
       * `DNS_ZONE_RESERVED` voor het panel-/nodedomein (behalve admin). FORBIDDEN `DNS_NOT_ALLOWED` zonder toegang tot eigen
       * DNS (zie DnsUserAccess; voor `ownerUserId` telt die van de nieuwe eigenaar niet: een admin mag altijd),
       * PRECONDITION_FAILED `DNS_ZONE_LIMIT` als de limiet bereikt is.
       */
      create: mutation("user", z.object({ name: s.DnsZoneName, ownerUserId: s.Id.nullable().default(null) }), s.DnsZoneDetail),
      get: query("user", byId, s.DnsZoneDetail),
      /** TXT-controle; klopt het, dan komt de zone op de nameservers. `force`: alleen volledige admin. */
      verify: mutation("user", byId.extend({ force: z.boolean().default(false) }), s.DnsZoneDetail),
      /** Eigenaar of admin. De zone verdwijnt van alle nameservers. */
      delete: mutation("user", byId, s.Ok),
      /** Eigenaar of admin: DNSSEC aan/uit (aan = ECDSAP256SHA256, één CSK) en de standaard-TTL. */
      update: mutation("user", byId.extend({ dnssec: z.boolean().optional(), defaultTtl: s.DnsTtl.optional() }), s.DnsZoneDetail),
      /** De panelrecords nu opnieuw zetten (gebeurt ook vanzelf bij elke wijziging en elke 5 minuten). */
      sync: mutation("user", byId, s.DnsZoneDetail),
      /** NS bij de registrar, serial op alle nameservers, DS bij de parent. */
      check: mutation("user", byId, s.DnsZoneCheck),
      lastCheck: query("user", byId, s.DnsZoneCheck.nullable()),
      /** Zonebestand (RFC 1035) van de actieve zone, zonder DNSSEC-records. */
      export: query("user", byId, z.object({ filename: z.string(), text: z.string() })),
      /** Zonebestand plakken of AXFR bij de oude provider. Beheerde records en de apex-NS worden nooit overschreven. */
      import: mutation("user", s.DnsImportInput, s.DnsImportResult),
      /** Activiteitenlog van de zone (eigenaar, admin; nieuwste eerst). */
      activity: query("user", s.PageInput.extend({ id: s.Id }), s.page(s.ActivityEntry)),
    },
    records: {
      /** Eén RRset zetten (eigen waarden; beheerde waarden blijven). CONFLICT `DNS_RECORD_MANAGED` bij een botsing met een panelrecord. */
      set: mutation("user", s.DnsRecordSetInput, s.DnsZoneDetail),
      /** De eigen waarden van een RRset weghalen (beheerde blijven). */
      delete: mutation("user", s.DnsRecordDeleteInput, s.DnsZoneDetail),
    },
    /**
     * Delen (tabblad Delen, zie dns-schemas.ts). `list`/`add`/`update`/`remove`: alleen eigenaar of admin (FORBIDDEN
     * `OWNER_ONLY`; geen rol → NOT_FOUND `DNS_ZONE_NOT_FOUND`); `add` op een alleen-lezen zone → FORBIDDEN `DNS_NOT_ALLOWED`.
     * `add.who`: gebruikersnaam (login of weergavenaam) of Discord-ID van een bestaand account (NOT_FOUND `USER_NOT_FOUND`,
     * CONFLICT `USER_AMBIGUOUS`); een e-mailadres gaat via `invites.create`. BAD_REQUEST `IS_OWNER`, CONFLICT
     * `ALREADY_MEMBER`. `leave`: een lid verwijdert zichzelf (NOT_FOUND `NOT_A_MEMBER`). Niet met een API-sleutel
     * (FORBIDDEN `NOT_WITH_API_KEY`) behalve `list`.
     */
    members: {
      list: query("user", byId, z.array(s.DnsZoneMember)),
      add: mutation("user", byId.extend({ who: z.string().trim().min(1).max(100), role: s.DnsZoneMemberRole }), s.DnsZoneMember),
      update: mutation("user", byId.extend({ userId: s.Id, role: s.DnsZoneMemberRole }), s.DnsZoneMember),
      remove: mutation("user", byId.extend({ userId: s.Id }), s.Ok),
      leave: mutation("user", byId, s.Ok),
    },
  },

  databases: {
    list: query("user", server, z.array(s.Database)),
    create: mutation("user", server.extend({ name: z.string().regex(/^[a-zA-Z0-9_]{1,48}$/), hostId: s.Id.nullable().default(null) }), s.Database),
    resetPassword: mutation("user", byId, s.Database),
    delete: mutation("user", byId, s.Ok),
    /** Zijbalk: tonen we phpMyAdmin, welke database-hosts staan erin, en zijn er databases (externe hosts) die er niet in komen? */
    phpMyAdminInfo: query("user", none, s.PhpMyAdminInfo),
    /**
     * Eenmalige single-sign-on-URL naar phpMyAdmin (60 s geldig, eenmalig). Geeft FORBIDDEN `NO_DATABASES`
     * zonder databases (volledige admins mogen altijd). De gebruiker ziet in phpMyAdmin per node (serverkeuze met de
     * nodenamen) alle databases waar hij toegang toe heeft; een offline node ontbreekt dan in die sessie.
     */
    phpMyAdminUrl: mutation("user", none, z.object({ url: z.string() })),
  },

  /**
   * One-click apps voor websites (catalogus op de server, geen vrije URL's). Installeren vereist
   * files.write (en database.manage voor apps met database). Het werk loopt op de achtergrond;
   * `job` geeft de voortgang. `install` weigert met PRECONDITION_FAILED `PUBLIC_NOT_EMPTY` als
   * public/ al inhoud heeft en `replaceExisting` niet is gezet.
   */
  apps: {
    catalog: query("user", server, z.array(s.AppSummary)),
    check: query("user", server.extend({ appId: s.AppId }), s.AppPreflight),
    install: mutation(
      "user",
      server.extend({
        appId: s.AppId,
        replaceExisting: z.boolean().default(false),
        admin: z.object({ username: z.string().regex(/^[A-Za-z0-9_.-]{3,32}$/), email: z.email() }).nullable().default(null),
      }),
      s.AppJob,
    ),
    job: query("user", byId, s.AppJob),
    jobs: query("user", server, z.array(s.AppJob)),
  },

  backups: {
    list: query("user", server, z.array(s.Backup)),
    /** kind null = de standaard van de server (backups.settings). */
    create: mutation("user", server.extend({ name: z.string().max(100).nullable().default(null), includeDatabases: z.boolean().default(true), kind: s.BackupKind.nullable().default(null) }), s.Backup),
    restore: mutation("user", byId, s.Ok), // backup.restore
    delete: mutation("user", byId, s.Ok), // backup.create
    /**
     * Recht backup.restore. Een versleutelde backup komt standaard ontsleuteld (tar.zst) via het panel
     * (`/api/backups/<id>/download`, gestreamd door de daemon); `encrypted: true` geeft de bytes zoals ze op de locatie
     * staan (age; S3 als presigned URL) en mag alleen een admin (FORBIDDEN NOT_ADMIN).
     */
    downloadUrl: mutation("user", byId.extend({ encrypted: z.boolean().default(false) }), s.SignedUrl),
    /** Lopende backup of herstel van de server (null = niets of node onbereikbaar). Recht: backup.create of backup.restore. */
    progress: query("user", server, s.BackupProgress.nullable()),
    /** Lopende backup (backup.create) of herstel (backup.restore) afbreken. CONFLICT BACKUP_NOT_RUNNING / BACKUP_NOT_CANCELLABLE. */
    cancel: mutation("user", byId, s.Ok),
    // ---------- incrementeel (restic) ----------
    /** Backup-instellingen van de server: standaardsoort en retentie. Recht: backup.create of backup.restore. */
    settings: query("user", server, s.BackupSettings),
    /** Recht: backup.create. BAD_REQUEST RETENTION_EMPTY als alle keep-waarden 0 zijn. */
    updateSettings: mutation("user", server.extend({ defaultKind: s.BackupKind, retention: s.BackupRetention }), s.BackupSettings),
    /** Eén map van een incrementele backup (niet recursief). Recht: backup.restore. CONFLICT NOT_INCREMENTAL / BACKUP_NOT_COMPLETED. */
    browse: query("user", byId.extend({ path: s.SnapshotPath.default("") }), s.SnapshotListing),
    /**
     * Losse paden uit een incrementele backup terugzetten (de server blijft draaien). `destination`:
     * `original` overschrijft op de oorspronkelijke plek, `subdir` zet ze in /restore-<datum>/. Recht: backup.restore.
     */
    restoreFiles: mutation("user", byId.extend({ paths: z.array(s.SnapshotPath).min(1).max(100), destination: z.enum(["original", "subdir"]) }), z.object({ ok: z.literal(true), directory: z.string().nullable() })),
  },

  /**
   * Herstart met aftellen (recht `power`; Minecraft-templates, anders BAD_REQUEST `COUNTDOWN_NOT_SUPPORTED`).
   * Eén aftelling per server (CONFLICT `COUNTDOWN_RUNNING`). Staat de server niet aan, of is er met `onlyWithPlayers`
   * niemand online, dan herstart hij meteen en geeft `start` null terug.
   */
  restarts: {
    status: query("user", server, s.RestartCountdownStatus.nullable()),
    start: mutation("user", server.extend({ countdown: s.RestartCountdownConfig }), s.RestartCountdownStatus.nullable()),
    /** Annuleert de lopende aftelling (ook een die door een schema gestart is) en meldt dat aan de spelers. */
    cancel: mutation("user", server, s.Ok),
  },

  /**
   * BlueMap (3D-kaart) op Paper/Folia/Fabric. Status: elke toegang tot de server. Aan/uit: eigenaar of admin, en de
   * admin moet domeinen voor de server toestaan (FORBIDDEN `DOMAINS_NOT_ALLOWED`). Aan: installeert BlueMap via Modrinth
   * (Fabric: plus Fabric API), schrijft core.conf (`accept-download`, alleen met `acceptDownload: true`) en
   * webserver.conf (poort BLUEMAP_PORT in de container, niet gepubliceerd), en koppelt `hostname` als alleen-lezen
   * HTTP-domein (GET/HEAD) naar die poort. Domeinverificatie (TXT) en SSL zoals bij `domains.*`.
   * Uit: verwijdert jar, domein/route en (met `removeData`) de kaartdata en config.
   */
  bluemap: {
    status: query("user", server, s.BlueMapStatus),
    enable: mutation("user", server.extend({ hostname: s.Hostname, acceptDownload: z.literal(true), restart: z.boolean().default(false) }), s.BlueMapStatus),
    disable: mutation("user", server.extend({ removeData: z.boolean().default(false) }), s.BlueMapStatus),
  },

  schedules: {
    list: query("user", server, z.array(s.Schedule)),
    create: mutation("user", server.extend(s.ScheduleInput.shape), s.Schedule),
    update: mutation("user", byId.extend(s.ScheduleInput.shape), s.Schedule),
    delete: mutation("user", byId, s.Ok),
    runNow: mutation("user", byId, s.Ok),
  },

  /**
   * Git-deploy voor websites (`type: web`, anders BAD_REQUEST `NOT_A_WEBSITE`). Lezen vereist deploy.read,
   * instellen/deployen/annuleren deploy.manage. Eén deploy tegelijk per site (CONFLICT `DEPLOY_RUNNING`).
   * Fouten bij instellen: BAD_REQUEST `INVALID_REPO_URL`, `INVALID_BRANCH`, `INVALID_PATH`, `TOKEN_REQUIRED`.
   * Bij starten: PRECONDITION_FAILED `NOT_CONFIGURED`, `NO_DEPLOY_KEY`, `HOST_KEY_UNTRUSTED`, `DISK_EXCEEDED`.
   */
  deploy: {
    config: query("user", server, s.DeployConfig),
    configure: mutation("user", server.extend(s.DeployConfigInput.shape), s.DeployConfig),
    /** Koppeling verwijderen (token, sleutel en webhook vervallen; de geschiedenis blijft). */
    disconnect: mutation("user", server, s.Ok),
    /** Nieuwe ed25519-deploy key; de vorige werkt daarna niet meer. */
    generateKey: mutation("user", server, s.DeployConfig),
    /** Hostsleutels van de SSH-host van `repoUrl` ophalen via de node (TOFU: fingerprint tonen). */
    scanHostKey: mutation("user", server.extend({ repoUrl: z.string().trim().min(1).max(500) }), s.DeployHostKeyScan),
    /** De getoonde fingerprints vertrouwen (de node haalt ze opnieuw op; ze moeten overeenkomen). */
    trustHostKey: mutation("user", server.extend({ repoUrl: z.string().trim().min(1).max(500), fingerprints: z.array(z.string().max(100)).min(1).max(10) }), s.DeployConfig),
    rotateWebhookSecret: mutation("user", server, s.DeployConfig),
    /** Handmatige deploy van de ingestelde branch. */
    start: mutation("user", server, s.Deploy),
    /** Lopende deploy afbreken (vóór het omwisselen; daarna CONFLICT `NOT_CANCELLABLE`). */
    cancel: mutation("user", byId, s.Ok),
    list: query("user", server.extend(s.PageInput.shape), s.page(s.Deploy)),
    get: query("user", byId, s.DeployDetail),
  },
  /**
   * Staging → productie voor websites. Een staging-site is een (geslaagde) kopie van een website die nog bestaat
   * (servers.clone; `createStaging` is een kopie met de juiste naam). Publiceren (`start`, uuid = staging) zet
   * bestanden (en optioneel databases) van staging over productie: backup van productie, werkmap vullen, productie
   * kort stoppen, atomisch omwisselen met uitsluitingen, databases vervangen (met URL-vervanging), productie weer in
   * de oude staat. Mislukt iets, dan wordt productie teruggezet. Geen API-sleutels (FORBIDDEN `NOT_WITH_API_KEY`).
   * Rechten: staging `files.read` (+ `database.manage`), productie `files.write` + `power` + `backup.create`
   * (+ `database.manage`); eigenaar en admin hebben ze allemaal. Fouten: BAD_REQUEST `NOT_A_WEBSITE`,
   * `NOT_A_STAGING_SITE`, `NOTHING_TO_PUBLISH`, `CONFIRM_DATABASES`; PRECONDITION_FAILED `BACKUP_UNAVAILABLE`,
   * `DAEMON_TOO_OLD`, `DATABASE_NOT_MANAGED`, `SERVER_BUSY`; CONFLICT `PUBLISH_IN_PROGRESS`, `CLONE_IN_PROGRESS`.
   */
  publish: {
    info: query("user", server, s.PublishInfo),
    /** Staging-kopie maken (servers.clone met naam "<naam> (staging)", databases standaard mee). */
    createStaging: mutation("user", server.extend({ name: z.string().trim().min(1).max(100).optional(), copyDatabases: z.boolean().default(true), domain: s.Hostname.nullable().default(null) }), s.CloneJob),
    start: mutation("user", server.extend(s.PublishInput.shape), s.PublishJob),
    /** Voortgang; wie staging of productie mag zien. */
    job: query("user", byId, s.PublishJob),
    /** Publicaties waar deze site staging of productie van is (nieuwste eerst, max 20). */
    history: query("user", server, z.array(s.PublishJob)),
  },
  /** Alleen PHP-websites (templates php-8-*). Eigenaar of admin; opgeschort → FORBIDDEN `SUSPENDED` voor niet-admins. */
  siteSettings: {
    php: query("user", server, s.PhpSettingsInfo),
    /** Schrijft php/00-panel.ini en nginx/00-panel.conf via de daemon en herstart de site als hij draait. */
    updatePhp: mutation("user", server.extend({ settings: s.PhpSettings }), s.Ok),
  },

  /**
   * Uitnodigen per e-mail voor een server (subuser) of een DNS-zone (lid); zie ResourceInvite in schemas.ts.
   * Beheren (`list`/`create`/`resend`/`update`/`revoke`): wie de gebruikers van die server of zone beheert (eigenaar of
   * volledige admin; geen API-sleutel: FORBIDDEN `NOT_WITH_API_KEY`). `create` geeft altijd hetzelfde antwoord, of het adres
   * al een account heeft of niet. Fouten: FORBIDDEN `OWNER_ONLY` / `PERMISSION_ESCALATION` (meer rechten dan je zelf hebt),
   * BAD_REQUEST `DNS_ROLE_REQUIRED`, CONFLICT `ALREADY_INVITED` (open uitnodiging
   * voor dat adres: wijzig of verstuur hem opnieuw), PRECONDITION_FAILED `SMTP_NOT_CONFIGURED`, BAD_REQUEST `EMAIL_FAILED`,
   * TOO_MANY_REQUESTS `RATE_LIMITED` (per uitnodiger, per server/zone, per adres).
   * Accepteren: `info` en `acceptNew` openbaar (elk ongeldig token → BAD_REQUEST `INVALID_INVITE`, TOO_MANY_REQUESTS per
   * IP); `accept` met het huidige account (ook als het adres niet het bevestigde adres van dat account is: de link is het
   * bewijs). Heeft het account al toegang, dan verandert er niets (de uitnodiging is wel verbruikt). BAD_REQUEST `IS_OWNER`
   * (de eigenaar zelf). `acceptNew` maakt een account (gebruikersnaam + wachtwoord, bevestigd e-mailadres, geen quotum, geen eigen
   * DNS) en zet het sessiecookie; CONFLICT `USERNAME_TAKEN`. Activiteitenlog: `server.subuser.invite_email`,
   * `server.subuser.invite_accepted` (serverlog), `dns.member.invite_email`, `dns.member.invite_accepted` (zonelog),
   * `<…>.invite_resend|invite_update|invite_revoke`.
   */
  invites: {
    info: query("public", z.object({ token: s.InviteToken }), s.ResourceInviteInfo),
    accept: mutation("user", z.object({ token: s.InviteToken }), s.ResourceInviteAccepted),
    acceptNew: mutation("public", z.object({ token: s.InviteToken, username: s.LoginUsername, password: s.LoginPassword }), s.ResourceInviteAccepted),
    list: query("user", z.object({ resource: s.InviteResource }), z.array(s.ResourceInvite)),
    create: mutation("user", s.ResourceInviteCreate, s.ResourceInviteSent),
    resend: mutation("user", byId, s.ResourceInviteSent),
    update: mutation("user", byId.extend({ permissions: z.array(s.Permission).optional(), dnsRole: s.DnsZoneMemberRole.optional() }), s.ResourceInvite),
    revoke: mutation("user", byId, s.Ok),
  },

  subusers: {
    list: query("user", server, z.array(s.Subuser)),
    /**
     * Op Discord-ID, gebruikersnaam (login) of naam van een bekende gebruiker. Onbekend ID → leeg account. Alleen eigenaar.
     * Uitnodigen met alleen een e-mailadres: `invites.create` met `resource: { kind: "server" }`.
     */
    invite: mutation("user", server.extend({ who: z.string().min(1), permissions: z.array(s.Permission) }), s.Subuser),
    update: mutation("user", server.extend({ userId: s.Id, permissions: z.array(s.Permission) }), s.Subuser),
    remove: mutation("user", server.extend({ userId: s.Id }), s.Ok),
  },

  /**
   * Pakketten en (optionele) facturatie. Alles FORBIDDEN `PLANS_DISABLED` als pakketten uit staan
   * (behalve status/subscriptions/invoices/invoice, die werken altijd voor eigen gegevens).
   */
  billing: {
    status: query("user", none, s.BillingStatus),
    /** Zichtbare pakketten (leeg als pakketten uit staan), op sortering. */
    plans: query("user", none, z.array(s.Plan)),
    subscriptions: query("user", none, z.array(s.Subscription)),
    invoices: query("user", s.PageInput, s.page(s.Invoice)),
    /** Eigen factuur (volledige admin: elke factuur), printbaar. */
    invoice: query("user", byId, s.InvoiceDetail),
    /**
     * Pakket kiezen en alle servers van het pakket aanmaken (per onderdeel en per aantal één; node automatisch:
     * voldoende RAM/disk en vrije poorten, binnen de nodes van het onderdeel). Lukt een deel niet (geen capaciteit),
     * dan blijven de andere staan en is het abonnement "deels geleverd" (`delivery: partial`; de admins krijgen een
     * melding). Lukt geen enkele server, dan wordt niets aangemaakt en volgt de fout. Fouten: FORBIDDEN `PLANS_DISABLED` /
     * `SELF_SERVICE_DISABLED` / `TEMPLATE_NOT_ALLOWED`, NOT_FOUND `PLAN_NOT_FOUND`, BAD_REQUEST `SERVER_CHOICES_INVALID`,
     * PRECONDITION_FAILED `NO_CAPACITY` / `BILLING_PROVIDER_NOT_CONFIGURED`.
     * Betaald pakket: de servers staan opgeschort (`BILLING_UNPAID`) tot de eerste factuur betaald is.
     */
    subscribe: mutation("user", s.OrderInput, s.SubscribeResult),
    /** Betaalpagina voor een eigen open/achterstallige factuur. CONFLICT `INVOICE_NOT_OPEN`, PRECONDITION_FAILED `BILLING_DISABLED`. */
    pay: mutation("user", z.object({ invoiceId: s.Id }), z.object({ url: z.string() })),
    /**
     * Opzeggen (geldt voor alle servers van het abonnement). Betaald: aan het einde van de periode (servers opgeschort
     * met `SUBSCRIPTION_ENDED`); gratis: meteen. `deleteServer` (alleen gratis/meteen) verwijdert de servers direct;
     * `confirmName` moet dan de servernaam zijn (één server) of de pakketnaam (meerdere servers).
     */
    cancel: mutation("user", byId.extend({ deleteServer: z.boolean().default(false), confirmName: z.string().optional() }), s.Subscription),
    /** Opzegging intrekken (verlengen) zolang de periode nog loopt. */
    resume: mutation("user", byId, s.Subscription),
  },

  /**
   * Mailmodule (Postfix/Dovecot/Rspamd op de lokale node). Alles admin in deze ronde; `owner_user_id` staat alvast
   * in het datamodel. Daemon-aanroepen gaan naar de lokale node; onbereikbaar → DAEMON_UNREACHABLE (behalve
   * `status`, dat `reachable: false` geeft). Fouten: zie packages/api/mail-schemas.ts. Elke mutatie komt in het
   * activiteitenlog (`admin.mail.<onderdeel>.<actie>`).
   */
  mail: {
    status: query("admin", none, s.MailStatus),
    checks: {
      /** Draait de systeemcheck nu (daemon, ≤ 30 s) en bewaart het rapport. PRECONDITION_FAILED `MAIL_NOT_CONFIGURED`. */
      run: mutation("admin", none, s.MailCheckReport),
      /** Laatst bewaarde rapport (null = nooit). */
      last: query("admin", none, s.MailCheckReport.nullable()),
    },
    /**
     * Mailstack aanzetten. Gebruikt het laatste rapport als dat ≤ 1 uur oud is, anders eerst een nieuwe check;
     * een rode verplichte check → PRECONDITION_FAILED `MAIL_CHECKS_FAILED`. MAIL_HOSTNAME leeg → `MAIL_NOT_CONFIGURED`.
     */
    enable: mutation("admin", none, s.MailEnableResult),
    /**
     * Mailstack uit. `removeDns` (standaard true): de mailrecords die het panel zette (eigen DNS en Cloudflare) gaan weg
     * en het panel zet er geen meer tot `enable`; eigen records van gebruikers blijven staan. `dnsRemoved` = aantal records.
     */
    disable: mutation("admin", s.MailDisableInput.optional(), s.MailDisableResult),
    /**
     * Records van de mailserver zelf (A/AAAA van MAIL_HOSTNAME, SPF van de host, DMARC-autorisaties, PTR). Het panel zet
     * ze automatisch (eigen DNS, anders Cloudflare); PTR zet de hoster. Zie docs/mail.md, "Records worden automatisch gezet".
     */
    dns: {
      /** Met de status van de laatste controle (geen live lookup). */
      get: query("admin", none, s.MailHostDns),
      /** Live controleren (1.1.1.1 + 8.8.8.8). */
      check: mutation("admin", none, s.MailHostDns),
      /** Records opnieuw zetten: de mailserver en alle maildomeinen (eigen DNS en Cloudflare). Activiteitenlog `admin.mail.dns_sync`. */
      sync: mutation("admin", none, s.MailDnsSummary),
    },
    domains: {
      list: query("admin", none, z.array(s.MailDomain)),
      get: query("admin", byId, s.MailDomainDetail),
      /**
       * Maakt het domein, een DKIM-sleutel (RSA-2048, selector `dkim`, naar de daemon) en de aliassen postmaster@ en
       * abuse@ (naar `firstMailbox` als die meegegeven is, anders naar `postmasterTo`; geen van beide → BAD_REQUEST
       * `MAIL_POSTMASTER_TARGET_REQUIRED`). Bestaat al → CONFLICT `MAIL_DOMAIN_EXISTS`.
       */
      create: mutation("admin", s.MailDomainCreateInput, s.MailDomainDetail),
      /**
       * Een lagere max_quota_mb/max_mailboxes dan nu in gebruik → PRECONDITION_FAILED `MAIL_DOMAIN_QUOTA` / `MAIL_MAILBOX_LIMIT`.
       * `ownerUserId`: het domein met alles erin moet in de mailquota van de nieuwe eigenaar passen (`MAIL_QUOTA_*`).
       */
      update: mutation("admin", s.MailDomainUpdateInput, s.MailDomain),
      /** Handmatig als geverifieerd markeren (zonder TXT-record); daarna is het domein actief en gaat DKIM naar de daemon. */
      markVerified: mutation("admin", byId, s.MailDomain),
      /** Verwijdert domein, mailboxen (ook de Maildirs via de daemon), aliassen en DKIM. */
      delete: mutation("admin", byId, s.Ok),
      /** Te zetten records met de status van de laatste controle (geen live lookup). */
      dnsRecords: query("admin", byId, s.MailDnsRecords),
      /** Live controleren (1.1.1.1 + 8.8.8.8) en dns_status bijwerken. */
      checkDns: mutation("admin", byId, s.MailDnsRecords),
      /** Nieuwe DKIM-sleutel; `selector` weglaten = `dkim` + datum (yyyymmdd). Daarna moet het DKIM-record opnieuw. */
      rotateDkim: mutation("admin", byId.extend({ selector: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/).optional() }), s.MailDnsRecords),
      /**
       * Alle mailrecords zetten via de Cloudflare-koppeling en botsende records vervangen (alleen als een provider de
       * zone beheert; anders PRECONDITION_FAILED `MAIL_NO_DNS_PROVIDER` of `MAIL_ZONE_NOT_FOUND`). Het panel houdt bij welke
       * records van hem zijn. Controleert daarna opnieuw. (Zonder botsingen gebeurt dit ook automatisch, zie `syncDns`.)
       */
      applyDns: mutation("admin", byId, s.MailDnsRecords),
      /**
       * MTA-STS-modus (none/testing/enforce). De policy (`https://mta-sts.<domein>/.well-known/mta-sts.txt`, mx =
       * MAIL_HOSTNAME) serveert het panel alleen voor actieve, geverifieerde domeinen; het id in `_mta-sts` verandert mee.
       */
      setMtaSts: mutation("admin", s.MailMtaStsInput, s.MailDnsRecords),
      /** Activiteitenlog van het domein (eigenaar, domeinbeheerders en admins), nieuwste eerst; `cursor` = laatste id. */
      activity: query("admin", s.MailDomainActivityInput, s.MailDomainActivityPage),
      /**
       * De eigen waarden die met de mailrecords van dit domein botsen (MX naar een andere provider, eigen SPF/DMARC, …)
       * weghalen, zodat het panel zijn records zet: op de eigen DNS (zie de conflicten van de zone) en in een gekoppelde
       * Cloudflare-zone (alleen een admin; een klant krijgt FORBIDDEN `DNS_PROVIDER_ADMIN_ONLY`). PRECONDITION_FAILED
       * `MAIL_NOT_ON_OWN_DNS` als het domein op geen van beide staat. Activiteitenlog `admin.mail.domain.dns_replace`.
       */
      replaceDnsConflicts: mutation("admin", byId, s.MailDnsRecords),
      /**
       * Records opnieuw zetten (eigen DNS en Cloudflare, zonder botsingen te overschrijven) en daarna live controleren.
       * Activiteitenlog `admin.mail.domain.dns_sync`.
       */
      syncDns: mutation("admin", byId, s.MailDnsRecords),
    },
    /**
     * Domeinen in het panel die nog geen maildomein zijn (zones en apexen van webdomeinen), met eigenaar, eigen DNS en
     * botsende records; voor de keuzelijst bij "Maildomein toevoegen". Zie packages/api/mail-suggestions-schemas.ts.
     */
    domainSuggestions: query("admin", s.MailDomainSuggestionsAdminInput, s.MailDomainSuggestions),
    /**
     * Domeinbeheerders van een domein met een eigenaar (zie packages/api/mail-admins-schemas.ts). Een admin mag ze altijd
     * beheren. Activiteitenlog `admin.mail.domain_admin.<invite|update|remove>`; de beheerder krijgt een melding (`mail_access`), ook bij pauzeren/herstellen omdat de eigenaar zijn mail verliest of terugkrijgt (`paused`/`resumed`, server/mail/access-notify.ts).
     */
    domainAdmins: {
      list: query("admin", z.object({ domainId: s.Id }), z.array(s.MailDomainAdmin)),
      invite: mutation("admin", s.MailDomainAdminInvite, s.MailDomainAdmin),
      update: mutation("admin", s.MailDomainAdminUpdate, s.MailDomainAdmin),
      remove: mutation("admin", s.MailDomainAdminRef, s.Ok),
    },
    mailboxes: {
      /** Met quotaverbruik van de daemon (best effort: onbereikbaar → usedBytes null). */
      list: query("admin", z.object({ domainId: s.Id, search: z.string().trim().max(100).optional() }), z.array(s.MailMailbox)),
      create: mutation("admin", s.MailMailboxCreateInput, s.MailMailbox),
      update: mutation("admin", s.MailMailboxUpdateInput, s.MailMailbox),
      setPassword: mutation("admin", byId.extend({ password: s.MailPassword }), s.Ok),
      /** Verwijdert ook de Maildir (daemon). Aliassen die naar dit adres wezen blijven staan. */
      delete: mutation("admin", byId, s.Ok),
      /** Gedeelde mailbox (telt als mailbox, met quota; geen eigen wachtwoord). */
      createShared: mutation("admin", s.MailSharedCreateInput, s.MailMailbox),
      /** Leden van een gedeelde mailbox. */
      members: query("admin", z.object({ mailboxId: s.Id }), z.array(s.MailMailboxMember)),
      /** Leden vervangen (mailboxen in domeinen van dezelfde eigenaar); de daemon zet de Dovecot-ACL's. */
      setMembers: mutation("admin", s.MailSetMembersInput, z.array(s.MailMailboxMember)),
    },
    aliases: {
      list: query("admin", z.object({ domainId: s.Id }), z.array(s.MailAlias)),
      create: mutation("admin", s.MailAliasCreateInput, s.MailAlias),
      update: mutation("admin", s.MailAliasUpdateInput, s.MailAlias),
      delete: mutation("admin", byId, s.Ok),
    },
    /** Distributielijsten (tellen als alias voor de quota). Activiteitenlog `admin.mail.list.<actie>`. */
    lists: {
      list: query("admin", z.object({ domainId: s.Id }), z.array(s.MailList)),
      create: mutation("admin", s.MailListCreateInput, s.MailList),
      update: mutation("admin", s.MailListUpdateInput, s.MailList),
      delete: mutation("admin", byId, s.Ok),
    },
    /**
     * Mail importeren van een oude provider (imapsync in een tijdelijke container op de lokale node; voortgang via de
     * daemon). Activiteitenlog `admin.mail.import.<actie>`.
     */
    imports: {
      list: query("admin", s.MailImportListInput, z.array(s.MailImport)),
      get: query("admin", byId, s.MailImportDetail),
      create: mutation("admin", s.MailImportCreateInput, s.MailImport),
      rerun: mutation("admin", s.MailImportRerunInput, s.MailImport),
      cancel: mutation("admin", byId, s.MailImport),
      /** Alleen als hij niet loopt. */
      delete: mutation("admin", byId, s.Ok),
    },
    /**
     * Mailboxen in de backups: schema's per maildomein of per klant naar een backuplocatie, één tar.zst-object per mailbox
     * met SHA-256; herstel van een hele mailbox of één map. Activiteitenlog `admin.mail.backup.<actie>`.
     */
    backups: {
      policies: query("admin", none, z.array(s.MailBackupPolicy)),
      createPolicy: mutation("admin", s.MailBackupPolicyInput, s.MailBackupPolicy),
      updatePolicy: mutation("admin", s.MailBackupPolicyUpdateInput, s.MailBackupPolicy),
      deletePolicy: mutation("admin", byId, s.Ok),
      list: query("admin", s.MailBackupListInput, z.array(s.MailBackup)),
      get: query("admin", byId, s.MailBackupDetail),
      /** Nu een backup maken (zonder schema). */
      create: mutation("admin", s.MailBackupCreateInput, s.MailBackup),
      /** Verwijdert de objecten op de locatie en de rij. */
      delete: mutation("admin", byId, s.Ok),
      restore: mutation("admin", s.MailBackupRestoreInput, s.MailBackupItem),
      /** Huidige mappen van een mailbox (voor herstel van één map). */
      folders: query("admin", z.object({ mailboxId: s.Id }), s.MailFolderList),
    },
    /** SMTP-TLS-rapporten (RFC 8460) zoals DMARC: elke 5 minuten opgehaald, 180 dagen bewaard. */
    tlsrpt: {
      overview: query("admin", s.TlsRptAdminQuery, s.TlsRptOverview),
      reports: query("admin", s.TlsRptReportsInput, s.TlsRptReportPage),
      fetchNow: mutation("admin", none, s.TlsRptFetchResult),
    },
    /** Agenda en contacten (Radicale, compose-profiel `mail-dav`); inloggen met de mailboxgegevens. */
    dav: {
      status: query("admin", none, s.MailDavStatus),
      enable: mutation("admin", none, s.MailDavStatus),
      disable: mutation("admin", none, s.MailDavStatus),
    },
    /**
     * Mailhosting per klant. Effectief = eigen instelling (override) ?? som van de lopende pakketten ?? geen mail.
     * Ook admin-acties in een domein met een eigenaar moeten binnen de quota van die eigenaar blijven.
     */
    quotas: {
      get: query("admin", z.object({ userId: s.Id }), s.MailQuotaOverview),
      set: mutation("admin", s.MailUserQuotaInput, s.MailQuotaOverview),
      /** Eigen instelling weg: dan gelden de pakketten weer. */
      clear: mutation("admin", z.object({ userId: s.Id }), s.MailQuotaOverview),
    },
    queue: {
      list: query("admin", none, z.array(s.MailQueueItem)),
      flush: mutation("admin", none, s.Ok),
      delete: mutation("admin", z.object({ queueId: s.MailQueueId }), s.Ok),
    },
    /**
     * DMARC-aggregaterapporten (zie packages/api/dmarc-schemas.ts). Het panel haalt ze elke 5 minuten via de daemon op
     * (`fetchNow` = meteen) en bewaart ze 180 dagen.
     */
    dmarc: {
      overview: query("admin", s.DmarcAdminQuery, s.DmarcOverview),
      reports: query("admin", s.DmarcReportsAdminInput, s.DmarcReportPage),
      report: query("admin", byId, s.DmarcReportDetail),
      /** Records `<domein>._report._dmarc.<MAIL_HOSTNAME>` per geverifieerd domein, live gecontroleerd. Leeg zonder MAIL_HOSTNAME. */
      authorizations: query("admin", none, z.array(s.DmarcAuthorization)),
      fetchNow: mutation("admin", none, s.DmarcFetchResult),
    },
    /**
     * Quarantaine (hold-queue van Postfix, gespiegeld in mail.quarantine). Zie packages/api/mail-quarantine-schemas.ts.
     * Activiteitenlog: `admin.mail.quarantine.<release|delete|settings>`.
     */
    quarantine: {
      list: query("admin", s.MailQuarantineListInput, s.MailQuarantineList),
      get: query("admin", byId, s.MailQuarantineItem),
      /** Veilige tekstweergave via de daemon (alleen zolang het bericht in quarantaine staat). */
      preview: query("admin", byId, s.MailQuarantinePreview),
      /** Vrijgeven: het bericht wordt alsnog afgeleverd; `allowSender` zet de afzender op de lijst van alle ontvangende domeinen. */
      release: mutation("admin", s.MailQuarantineReleaseInput, s.MailQuarantineItem),
      delete: mutation("admin", byId, s.Ok),
      settings: query("admin", none, s.MailQuarantineSettings),
      /** Bewaartermijn (ook van de trace) en maximale omvang; opruimen gebeurt elk uur. */
      updateSettings: mutation("admin", s.MailQuarantineSettings, s.MailQuarantineSettings),
    },
    /** Toegestane afzenders per domein (Rspamd zet hun mail niet in quarantaine voor spam). Activiteitenlog `admin.mail.allowlist.<add|remove>`. */
    allowlist: {
      list: query("admin", z.object({ domainId: s.Id.optional() }).default({}), z.array(s.MailAllowEntry)),
      add: mutation("admin", s.MailAllowCreateInput, s.MailAllowEntry),
      remove: mutation("admin", byId, s.Ok),
    },
    /** Message trace uit de logs van Postfix en Rspamd (bewaartermijn als de quarantaine). */
    trace: {
      search: query("admin", s.MailTraceSearchInput, s.MailTraceList),
      get: query("admin", byId, s.MailTraceDetail),
    },
    /** Afgeleverd/spam/quarantaine/geweigerd/teruggestuurd per tijdvak. */
    stats: query("admin", s.MailStatsInput, s.MailStats),
    /**
     * Beveiliging (zie packages/api/mail-security-schemas.ts): standaardlimieten, automatisch blokkeren, brute force,
     * postscreen. Wijzigingen gaan meteen naar de daemon (limieten-map, postscreen-lijst). Activiteitenlog
     * `admin.mail.security.<settings|ip_block|ip_unblock|customer_limits>`.
     */
    security: {
      settings: query("admin", none, s.MailSecuritySettings),
      updateSettings: mutation("admin", s.MailSecuritySettings, s.MailSecuritySettings),
      /** Overschrijdingen van de uitgaande limiet (nieuwste eerst). */
      sendHits: query("admin", z.object({ limit: z.number().int().min(1).max(500).default(100) }).default({ limit: 100 }), z.array(s.MailSendLimitHit)),
      /** Mailboxen die niet mogen versturen. */
      blockedSenders: query("admin", none, z.array(s.MailBlockedSender)),
      /** Mislukte logins per IP, laatste 24 uur. */
      authFailures: query("admin", none, z.array(s.MailAuthFailureSummary)),
      ipBlocks: {
        list: query("admin", s.MailIpBlockListInput, z.array(s.MailIpBlock)),
        /** Met de hand blokkeren; BAD_REQUEST `MAIL_INVALID_CIDR` / `MAIL_IP_PROTECTED`. */
        add: mutation("admin", s.MailIpBlockCreateInput, s.MailIpBlock),
        /** Opheffen (de teller begint opnieuw). */
        lift: mutation("admin", byId, s.Ok),
      },
      /** Limiet per mailbox voor alle mailboxen in de domeinen van een klant (null = de standaard). */
      customerLimits: query("admin", z.object({ userId: s.Id }), s.MailCustomerSendLimits),
      setCustomerLimits: mutation("admin", s.MailCustomerSendLimits, s.MailCustomerSendLimits),
    },
    /** Beveiliging per mailbox: limieten, verzendblokkade, webmail-only, 2FA en app-wachtwoorden. Activiteitenlog `admin.mail.mailbox.<…>`. */
    mailboxSecurity: {
      get: query("admin", byId, s.MailMailboxSecurity),
      update: mutation("admin", s.MailMailboxSecurityUpdateInput, s.MailMailboxSecurity),
      /** Verzenden weer toestaan (en de melding wissen). */
      unblockSending: mutation("admin", byId, s.MailMailboxSecurity),
      /** Verzenden met de hand blokkeren. */
      blockSending: mutation("admin", byId.extend({ reason: z.string().trim().max(200).nullable().default(null) }), s.MailMailboxSecurity),
      /** Webmail-2FA uitzetten (bv. telefoon kwijt). */
      resetTotp: mutation("admin", byId, s.MailMailboxSecurity),
      createAppPassword: mutation("admin", z.object({ mailboxId: s.Id, name: s.MailAppPasswordName }), s.MailAppPasswordCreated),
      revokeAppPassword: mutation("admin", byId, s.Ok),
    },
    /**
     * Relay-host (smarthost) voor alle uitgaande mail, voor machines waar poort 25 uitgaand dicht zit. Het wachtwoord staat
     * versleuteld in settings en wordt nooit teruggegeven. Activiteitenlog `admin.mail.relay.update`.
     */
    relay: {
      get: query("admin", none, s.MailRelaySettings),
      update: mutation("admin", s.MailRelayUpdateInput, s.MailRelaySettings),
      /** Proefverbinding via de daemon (TLS + AUTH, niets versturen); `password: null` = het opgeslagen wachtwoord. */
      test: mutation("admin", s.MailRelayUpdateInput.omit({ enabled: true }), s.MailRelayTestResult),
    },
  },

  /**
   * Mailhosting voor klanten: eigen maildomeinen, mailboxen en aliassen binnen de mailquota (zie `mail.quotas`), en
   * domeinen waarvan de gebruiker domeinbeheerder is (zie `domainAdmins`). Alles behalve `quota` en `access` geeft
   * FORBIDDEN `MAIL_NOT_ENABLED` als MAIL_HOSTNAME leeg is of de gebruiker geen mailquota met enabled heeft en ook geen
   * domein beheert (`domains.create` vraagt altijd een eigen quota). Elk domein-/mailbox-/alias-id wordt gecontroleerd
   * op eigendom of beheer (andermans id → NOT_FOUND); een beheerder zonder het nodige recht → FORBIDDEN
   * `MAIL_DOMAIN_PERMISSION`, verwijderen als beheerder → FORBIDDEN `MAIL_OWNER_ONLY`. Wat een beheerder aanmaakt telt
   * voor de quota van de eigenaar. Een nieuw domein
   * is pas actief (in de views, dus bij Postfix/Dovecot) na `domains.verify` met het TXT-record `_bssg-verify.<domein>`.
   * Fouten: zie packages/api/mail-schemas.ts. Activiteitenlog: `mail.<onderdeel>.<actie>`.
   */
  myMail: {
    /**
     * Eigen mailquota; null = geen eigen mailhosting (dan kan de gebruiker nog wel domeinbeheerder zijn, zie `access`).
     * Gooit niet.
     */
    quota: query("user", none, s.MailQuotaOverview.nullable()),
    /** Of de pagina Mail er is (eigen mailquota of domeinbeheerder) en hoeveel eigen/beheerde domeinen. Gooit niet. */
    access: query("user", none, s.MyMailAccess),
    domains: {
      /** Eigen domeinen plus beheerde domeinen; `access` per domein geeft de rol en rechten van deze gebruiker. */
      list: query("user", none, z.array(s.MailDomain)),
      get: query("user", byId, s.MailDomainDetail),
      /**
       * Maakt het domein met een verificatietoken en een DKIM-sleutel. Ongeverifieerd (DKIM pas na de verificatie naar de
       * daemon), behalve als de gebruiker het al bewezen heeft: een geverifieerde zone, webdomein of maildomein van hem
       * dekt het, of het ligt in een actieve zone van een ander waarop hij de rol beheren heeft (zie `domainSuggestions`).
       */
      create: mutation("user", s.MyMailDomainCreateInput, s.MailDomainDetail),
      delete: mutation("user", byId, s.Ok),
      dnsRecords: query("user", byId, s.MailDnsRecords),
      /** Live controleren; vóór de verificatie PRECONDITION_FAILED `MAIL_DOMAIN_UNVERIFIED`. */
      checkDns: mutation("user", byId, s.MailDnsRecords),
      /** TXT-record controleren; klopt het, dan is het domein vanaf nu actief (anders blijft `verification.status` missing/wrong). */
      verify: mutation("user", byId, s.MailDnsRecords),
      setMtaSts: mutation("user", s.MailMtaStsInput, s.MailDnsRecords),
      /** Activiteitenlog van het domein (eigenaar of volledige beheerder, recht `admins`). */
      activity: query("user", s.MailDomainActivityInput, s.MailDomainActivityPage),
      /**
       * Zoals `mail.domains.replaceDnsConflicts`; vraagt het recht `dns` op het maildomein én recht op de mailrecords van
       * de zone (eigenaar, beheerder of domeinbeheerder met `dns`). Activiteitenlog `mail.domain.dns_replace`.
       */
      replaceDnsConflicts: mutation("user", byId, s.MailDnsRecords),
      /** Zoals `mail.domains.syncDns` (recht `dns`). Activiteitenlog `mail.domain.dns_sync`. */
      syncDns: mutation("user", byId, s.MailDnsRecords),
    },
    /**
     * Domeinen die de gebruiker al heeft en die nog geen maildomein zijn: eigen zones, zones van een ander met de rol
     * beheren, apexen van zijn webdomeinen en subdomeinen onder een eigen geverifieerd maildomein. Per domein: al
     * geverifieerd (dan maakt `domains.create` het meteen actief, zonder TXT-stap), op eigen DNS (het panel zet de
     * mailrecords) en botsende records. Zonder mailrechten (geen eigen mailquota of geen MAIL_HOSTNAME) een lege lijst.
     * Gooit niet. Zie packages/api/mail-suggestions-schemas.ts.
     */
    domainSuggestions: query("user", none, s.MailDomainSuggestions),
    /**
     * Domeinbeheerders van een eigen domein: alleen de eigenaar en volledige beheerders (recht `admins`); een beheerder
     * wordt nooit eigenaar en kan het domein niet verwijderen. Uitnodigen op Discord-ID of gebruikersnaam (zoals subusers).
     * Activiteitenlog `mail.domain_admin.<invite|update|remove>`; de beheerder krijgt een melding (`mail_access`), ook bij pauzeren/herstellen omdat de eigenaar zijn mail verliest of terugkrijgt (`paused`/`resumed`, server/mail/access-notify.ts).
     */
    domainAdmins: {
      list: query("user", z.object({ domainId: s.Id }), z.array(s.MailDomainAdmin)),
      invite: mutation("user", s.MailDomainAdminInvite, s.MailDomainAdmin),
      update: mutation("user", s.MailDomainAdminUpdate, s.MailDomainAdmin),
      remove: mutation("user", s.MailDomainAdminRef, s.Ok),
    },
    mailboxes: {
      list: query("user", z.object({ domainId: s.Id, search: z.string().trim().max(100).optional() }), z.array(s.MailMailbox)),
      /** De eerste mailbox van een domein krijgt ook postmaster@ en abuse@ (tellen niet mee voor de aliasquota). */
      create: mutation("user", s.MailMailboxCreateInput, s.MailMailbox),
      update: mutation("user", s.MailMailboxUpdateInput, s.MailMailbox),
      setPassword: mutation("user", byId.extend({ password: s.MailPassword }), s.Ok),
      delete: mutation("user", byId, s.Ok),
      createShared: mutation("user", s.MailSharedCreateInput, s.MailMailbox),
      members: query("user", z.object({ mailboxId: s.Id }), z.array(s.MailMailboxMember)),
      setMembers: mutation("user", s.MailSetMembersInput, z.array(s.MailMailboxMember)),
    },
    aliases: {
      list: query("user", z.object({ domainId: s.Id }), z.array(s.MailAlias)),
      create: mutation("user", s.MailAliasCreateInput, s.MailAlias),
      update: mutation("user", s.MailAliasUpdateInput, s.MailAlias),
      delete: mutation("user", byId, s.Ok),
    },
    lists: {
      list: query("user", z.object({ domainId: s.Id }), z.array(s.MailList)),
      create: mutation("user", s.MailListCreateInput, s.MailList),
      update: mutation("user", s.MailListUpdateInput, s.MailList),
      delete: mutation("user", byId, s.Ok),
    },
    imports: {
      list: query("user", s.MailImportListInput, z.array(s.MailImport)),
      get: query("user", byId, s.MailImportDetail),
      create: mutation("user", s.MailImportCreateInput, s.MailImport),
      rerun: mutation("user", s.MailImportRerunInput, s.MailImport),
      cancel: mutation("user", byId, s.MailImport),
      delete: mutation("user", byId, s.Ok),
    },
    /** Backups van de eigen domeinen (schema's beheert de admin); herstel van een mailbox of map. */
    backups: {
      list: query("user", z.object({ domainId: s.Id }), z.array(s.MailBackup)),
      get: query("user", byId, s.MailBackupDetail),
      restore: mutation("user", s.MailBackupRestoreInput, s.MailBackupItem),
      folders: query("user", z.object({ mailboxId: s.Id }), s.MailFolderList),
    },
    tlsrpt: {
      overview: query("user", s.TlsRptDomainQuery, s.TlsRptOverview),
      reports: query("user", s.TlsRptReportsDomainInput, s.TlsRptReportPage),
    },
    /** DMARC-rapporten van een eigen domein (andermans domein of rapport → NOT_FOUND). */
    dmarc: {
      overview: query("user", s.DmarcDomainQuery, s.DmarcOverview),
      reports: query("user", s.DmarcReportsDomainInput, s.DmarcReportPage),
      report: query("user", byId, s.DmarcReportDetail),
    },
    /**
     * Quarantaine, toegestane afzenders, trace en statistieken van de eigen domeinen (zelfde invoer en uitvoer als bij
     * `mail.*`). Alleen berichten met een ontvanger in een eigen domein (uitgaand: met een eigen afzender); andermans id
     * → NOT_FOUND. Vrijgeven/verwijderen van een bericht dat ook voor anderen is → PRECONDITION_FAILED `MAIL_QUARANTINE_SHARED`.
     * Activiteitenlog `mail.quarantine.<release|delete>`, `mail.allowlist.<add|remove>`.
     */
    quarantine: {
      list: query("user", s.MailQuarantineListInput, s.MailQuarantineList),
      get: query("user", byId, s.MailQuarantineItem),
      preview: query("user", byId, s.MailQuarantinePreview),
      release: mutation("user", s.MailQuarantineReleaseInput, s.MailQuarantineItem),
      delete: mutation("user", byId, s.Ok),
    },
    allowlist: {
      list: query("user", z.object({ domainId: s.Id.optional() }).default({}), z.array(s.MailAllowEntry)),
      add: mutation("user", s.MailAllowCreateInput, s.MailAllowEntry),
      remove: mutation("user", byId, s.Ok),
    },
    trace: {
      search: query("user", s.MailTraceSearchInput, s.MailTraceList),
      get: query("user", byId, s.MailTraceDetail),
    },
    stats: query("user", s.MailStatsInput, s.MailStats),
    /**
     * Beveiliging van een eigen mailbox (zelfde uitvoer als `mail.mailboxSecurity`). Limieten en de verzendblokkade zijn
     * alleen te zien (een admin wijzigt ze); `update` met `sendLimit*` → FORBIDDEN `MAIL_ADMIN_ONLY`.
     */
    mailboxSecurity: {
      get: query("user", byId, s.MailMailboxSecurity),
      update: mutation("user", s.MailMailboxSecurityUpdateInput, s.MailMailboxSecurity),
      resetTotp: mutation("user", byId, s.MailMailboxSecurity),
      createAppPassword: mutation("user", z.object({ mailboxId: s.Id, name: s.MailAppPasswordName }), s.MailAppPasswordCreated),
      revokeAppPassword: mutation("user", byId, s.Ok),
    },
  },

  admin: {
    dashboard: query("admin", none, z.object({ nodes: z.array(s.NodeHealth), alerts: z.array(s.DashboardAlert), serverCount: z.number().int(), userCount: z.number().int() })),

    nodes: {
      list: query("admin", none, z.array(s.Node)),
      get: query("admin", byId, s.Node.extend({ health: s.NodeHealth })),
      /** `token` en `installCommand` worden maar één keer getoond. */
      create: mutation("admin", s.NodeInput, z.object({ node: s.Node, token: z.string(), installCommand: z.string() })),
      update: mutation("admin", byId.extend(s.NodeInput.shape), s.Node),
      delete: mutation("admin", byId, s.Ok),
      regenerateToken: mutation("admin", byId, z.object({ token: z.string(), installCommand: z.string() })),
      /**
       * Node toevoegen met een eenmalige join-code: `curl -fsSL https://<PANEL_DOMAIN>/join | sudo bash -s -- <code>`.
       * Het echte node-token staat niet in het commando. De code is 1 uur geldig en eenmalig.
       */
      createJoin: mutation("admin", s.NodeJoinInput, z.object({ node: s.Node, joinCommand: z.string(), expiresAt: z.date() })),
      /** Nieuwe join-code voor een node die nog niet klaar is (vervangt eerdere codes). */
      joinCommand: mutation("admin", byId, z.object({ joinCommand: z.string(), expiresAt: z.date() })),
      /** Live voortgang van de installatie; controleert ook DNS en bereikbaarheid, en maakt bij "ready" de allocaties. */
      joinStatus: query("admin", byId, s.NodeJoinStatus),
      /**
       * Controles van het node-domein: A/AAAA via 1.1.1.1 en 8.8.8.8, en http(s)://<fqdn>/.well-known/panel-node/<nonce>
       * van buitenaf (bewijs van de daemon). Achter NPM: wijst NPM naar het adres waar Caddy luistert? `fresh` = niet uit
       * de cache van 5 s (knop "opnieuw controleren").
       */
      checkReachability: query("admin", byId.extend({ fresh: z.boolean().default(false) }), s.NodeReachability),
      /** Voor de wizard: zet het panel het A-record van dit node-domein zelf (eigen DNS of Cloudflare)? */
      dnsPreview: query("admin", z.object({ name: z.string().max(100), fqdn: z.string().max(253).optional() }), s.NodeDnsPreview),
      /** De node haalt de huidige daemon-binary van het panel en herstart. */
      updateDaemon: mutation("admin", byId, s.Ok),
      uninstallCommand: query("admin", byId, z.object({ command: z.string() })),
      /**
       * HTTP(S)-relay: alle HTTP(S) van deze node (sites, domeinen, node-API, console) loopt via relayNodeId
       * (null = eigen 80/443). Zet DNS-records via gekoppelde providers naar het nieuwe IP en meldt de rest in `dns`.
       * Fouten: RELAY_NOT_ALLOWED (lokale node, relay zonder 80/443, relay die zelf via een relay loopt, of zichzelf),
       * NODE_IS_RELAY (deze node is zelf relay voor andere nodes).
       */
      setHttpRelay: mutation("admin", byId.extend({ relayNodeId: s.Id.nullable() }), z.object({ node: s.Node, dns: z.array(s.RelayDnsRecord) })),
      /** Relay-keuze, tunnelstatus (van beide kanten) en de DNS-records die naar de HTTP(S)-ingang moeten wijzen. */
      relayStatus: query("admin", byId, s.NodeRelayStatus),
      /**
       * Nginx Proxy Manager: instellingen (zonder geheimen), laatste melding van de daemon en het omzetcommando.
       */
      npmStatus: query("admin", byId, s.NodeNpmStatus),
      /**
       * Node achter NPM zetten (settings) of terug naar direct (null). Wachtwoord en Cloudflare-token worden versleuteld
       * bewaard en nooit teruggegeven. Fouten: NPM_NOT_ALLOWED (HTTP(S)-relay actief of de node is relay voor anderen),
       * NPM_PASSWORD_REQUIRED (eerste keer zonder wachtwoord), CLOUDFLARE_TOKEN_REQUIRED (ssl cloudflare zonder token).
       */
      setNpm: mutation("admin", byId.extend({ settings: s.NodeNpmInput.nullable() }), s.NodeNpmStatus),
      /**
       * "Test verbinding": de daemon logt in bij NPM (velden die ontbreken komen uit de bewaarde instellingen) en telt
       * de proxy hosts. Wijzigt niets. PRECONDITION_FAILED NPM_PASSWORD_REQUIRED, daemon onbereikbaar: DAEMON_UNREACHABLE.
       */
      testNpm: mutation("admin", byId.extend({ url: z.string().max(200).optional(), email: z.string().max(200).optional(), password: z.string().max(200).optional() }), s.NpmTestResult),
      /**
       * Secundaire nameserver op deze node (docs/dns.md): instellingen, sync per zone met de primaire, poortcontrole,
       * het overzicht van alle nameservers, glue-records en waarschuwingen (één nameserver, alles op één machine of /24).
       */
      dnsStatus: query("admin", byId, s.NodeDnsStatus),
      /**
       * Nameserver aan/uit, NS-hostnaam en IP's. De eerste keer aan maakt een TSIG-sleutel. Werkt de lijst bij, roept de
       * primaire bij (NS-set, allow-axfr, also-notify) en vraagt de daemon de configuratie op te halen.
       * Fouten: BAD_REQUEST DNS_LOCAL_IS_PRIMARY (lokale node), DNS_IP_REQUIRED (geen IPv4 of IPv6),
       * CONFLICT DNS_HOSTNAME_TAKEN.
       */
      setDns: mutation("admin", byId.extend(s.NodeDnsInput.shape), s.NodeDnsStatus),
      /** Nieuwe TSIG-sleutel (de oude vervalt direct). PRECONDITION_FAILED DNS_NOT_CONFIGURED. */
      rotateDnsTsig: mutation("admin", byId, s.NodeDnsStatus),
      /** Poort 53 (UDP en TCP) van buitenaf controleren, vanaf het panel. PRECONDITION_FAILED DNS_NOT_CONFIGURED / DNS_IP_REQUIRED. */
      checkDnsPort: mutation("admin", byId, s.DnsPortCheck),
      /** SFTP-poort van de node van buitenaf testen (zelfde meting als servers.checkPorts). */
      checkSftpPort: mutation("admin", byId, s.PortCheckResult),
      /** UPnP: poorten openen in de router van de node; de daemon bewaart de keuze. Daemon onbereikbaar: DAEMON_UNREACHABLE. */
      upnp: query("admin", byId, s.NodeUpnpStatus),
      setUpnp: mutation("admin", byId.extend({ settings: s.UpnpSettings }), s.NodeUpnpStatus),
    },

    /**
     * Onderhoudsmodus per node en evacueren. In onderhoud: geen nieuwe servers op de node (PRECONDITION_FAILED
     * `NODE_IN_MAINTENANCE` bij aanmaken, quotum, pakketten en verplaatsen naar de node); eigenaren zien een banner.
     * Evacueren verhuist servers met `admin.servers.transfer`, `concurrency` tegelijk; mislukte blijven op de oude node.
     * Fouten: PRECONDITION_FAILED `NODE_NOT_IN_MAINTENANCE` (evacueren zonder onderhoud), CONFLICT `EVACUATION_RUNNING`,
     * BAD_REQUEST `SERVER_NOT_ON_NODE` / `TARGET_INVALID`.
     */
    maintenance: {
      /** Aanzetten of bijwerken (tekst, planning). Meldt de eigenaren als `notifyOwners`. */
      set: mutation("admin", s.MaintenanceInput, s.Node),
      /** Onderhoud beëindigen: de node neemt weer servers aan; wachtende verhuizingen worden geannuleerd (geen terugverhuizing). */
      end: mutation("admin", byId, s.Node),
      /** Doelnodes per server (vrije RAM/disk/allocations, domeinen, HTTP-modus) en een automatisch voorstel. */
      plan: query("admin", byId.extend({ uuids: z.array(s.Uuid).optional() }), s.EvacuationPlan),
      evacuate: mutation("admin", s.EvacuateInput, s.Evacuation),
      /** Laatste evacuatie van deze node (null = nooit). */
      evacuation: query("admin", byId, s.Evacuation.nullable()),
      /** Wachtende verhuizingen annuleren; lopende maken hun verhuizing af. `id` = node. */
      cancel: mutation("admin", byId, s.Evacuation),
    },

    /**
     * Import vanuit Pterodactyl of Pelican (Application API, alleen lezen; de bron wordt nooit gewijzigd).
     * Eén import tegelijk. Sleutels versleuteld bewaard tot `disconnect` of tot de import klaar is.
     * Fouten: BAD_REQUEST `SOURCE_UNREACHABLE` / `SOURCE_UNAUTHORIZED` / `SOURCE_INVALID`, NOT_FOUND `NO_IMPORT`,
     * CONFLICT `IMPORT_RUNNING`, PRECONDITION_FAILED `NOT_CONNECTED`.
     */
    importer: {
      get: query("admin", none, s.ImportSession.nullable()),
      /** Verbindt, leest gebruikers/nodes/eggs/servers en stelt een mapping voor (vervangt een eerdere, niet-lopende import). */
      connect: mutation("admin", s.ImportConnectInput, s.ImportSession),
      /** Bron opnieuw inlezen; bestaande keuzes en voortgang blijven. */
      refresh: mutation("admin", none, s.ImportSession),
      setMapping: mutation("admin", s.ImportMappingInput, s.ImportSession),
      /** Template-YAML (templates/SCHEMA.md) gemaakt uit een egg, om na te kijken en op te slaan met admin.templates.create. */
      convertEgg: query("admin", z.object({ eggId: z.number().int() }), z.object({ yaml: z.string(), errors: z.array(z.string()) })),
      /** Wat `start` zou doen; schrijft niets. */
      dryRun: query("admin", none, s.ImportPlan),
      /** Start of hervat (mislukte servers opnieuw): accounts aanmaken, dan per server aanmaken + bestanden overzetten, één tegelijk. */
      start: mutation("admin", none, s.ImportSession),
      /** Stopt na de server die nu bezig is. */
      cancel: mutation("admin", none, s.ImportSession),
      /** Import vergeten: sleutels en overzicht weg (geïmporteerde servers blijven). */
      disconnect: mutation("admin", none, s.Ok),
    },

    allocations: {
      list: query("admin", z.object({ nodeId: s.Id }), z.array(s.Allocation)),
      /** ports: "25565" of "25565-25600" of "25565,25570-25575" */
      /** protocol: tcp, udp of beide (standaard); een template met `ports` gaat voor. */
      create: mutation("admin", z.object({ nodeId: s.Id, ip: z.ipv4(), ports: z.string().min(1), protocol: z.enum(["tcp", "udp", "both"]).default("both") }), z.object({ created: z.number().int() })),
      delete: mutation("admin", byId, s.Ok),
    },

    servers: {
      list: query(
        "admin",
        s.PageInput.extend({
          search: z.string().optional(),
          ownerId: s.Id.optional(),
          nodeId: s.Id.optional(),
          type: s.ServerType.optional(),
          status: s.ServerStatus.optional(),
          suspended: z.boolean().optional(),
        }),
        s.page(s.ServerSummary),
      ),
      /** Maakt de server aan en start de installatie. */
      create: mutation(
        "admin",
        z.object({
          name: z.string().min(1).max(100),
          ownerId: s.Id,
          nodeId: s.Id,
          templateId: s.Id,
          /** Weglaten = de standaard van het template-type (settings.defaultLimitsByType), met `recommended` als die hoger is. */
          limits: s.Limits.optional(),
          /** Verplicht voor game-servers; de eerste is de primaire. Leeg voor web. */
          allocationIds: z.array(s.Id),
          variables: z.record(z.string(), z.string()).default({}),
          startOnInstall: z.boolean().default(true),
        }),
        s.ServerDetail,
      ),
      updateLimits: mutation("admin", server.extend({ limits: s.Limits }), s.Ok),
      updateOwner: mutation("admin", server.extend({ ownerId: s.Id }), s.Ok),
      updateAllocations: mutation("admin", server.extend({ allocationIds: z.array(s.Id) }), s.Ok),
      delete: mutation("admin", server, s.Ok),
      /**
       * Verplaatsen naar een andere node: stopt de server, kopieert de data (tar-stroom via het panel),
       * maakt hem aan op de doelnode, verwijdert hem pas daarna van de bron. Bij een fout blijft de bron intact.
       * `allocationIds` = vrije allocations op de doelnode (eerste = primair); weglaten = eerste vrije
       * (zoveel als de server nu heeft). Web: geen allocations. Domeinen en routes verhuizen mee.
       * Domeinen in de eigen DNS: records die naar de oude node wijzen worden vóór de route (en dus de SSL-aanvraag) op
       * de doelnode omgezet (korte TTL, begrensd wachten op de secundaires) en bij een fout teruggezet; zie `dns` in het resultaat.
       */
      transfer: mutation("admin", server.extend({ nodeId: s.Id, allocationIds: z.array(s.Id).optional() }), s.TransferResult),
      /** Voortgang van een lopende verhuizing van deze server (null = er loopt er geen). */
      transferStatus: query("admin", server, s.TransferStatus.nullable()),
      /** Opschorten stopt de server; eigenaar en subusers kunnen dan niet starten, schrijven of SFTP'en. Admins wel. */
      /** Domeinen koppelen aan een game-server toestaan (bv. play.example.com of map.example.com). */
      setDomainsAllowed: mutation("admin", server.extend({ allowed: z.boolean() }), s.Ok),
      /** Webterminal/SSH-shell voor deze server toestaan (standaard aan; globaal: settings.terminalEnabled). */
      setTerminalAllowed: mutation("admin", server.extend({ allowed: z.boolean() }), s.Ok),
      setSuspended: mutation("admin", server.extend({ suspended: z.boolean(), reason: z.string().max(500).nullable().default(null) }), s.Ok),
      /** Andere template (zelfde type). Variabelen die de nieuwe template ook kent blijven; reinstall=true draait het install-script. */
      changeTemplate: mutation("admin", server.extend({ templateId: s.Id, reinstall: z.boolean().default(false) }), s.Ok),
    },

    templates: {
      list: query("admin", none, z.array(s.TemplateSummary)),
      get: query("admin", byId, s.TemplateDetail),
      /** YAML volgens templates/SCHEMA.md; slug uit de YAML. */
      create: mutation("admin", z.object({ yaml: z.string().min(1) }), s.TemplateDetail),
      update: mutation("admin", byId.extend({ yaml: z.string().min(1) }), s.TemplateDetail),
      delete: mutation("admin", byId, s.Ok),
      /** Egg-bestand (Pterodactyl/Pelican, JSON of YAML) omzetten naar template-YAML; slaat niets op. `EGG_INVALID` = geen egg. */
      fromEgg: mutation("admin", z.object({ text: z.string().min(1).max(1_000_000) }), z.object({ yaml: z.string(), errors: z.array(z.string()), notes: z.array(z.string()) })),
      /** Valideert zonder op te slaan. */
      validate: mutation("admin", z.object({ yaml: z.string() }), z.object({ ok: z.boolean(), errors: z.array(z.string()) })),
    },

    users: {
      list: query("admin", s.PageInput.extend({ search: z.string().optional() }), s.page(s.AdminUser)),
      get: query("admin", byId, s.AdminUser),
      /** Vooraf aanmaken op Discord-ID; naam en avatar komen bij de eerste login. */
      create: mutation("admin", z.object({ discordId: s.DiscordId }), s.AdminUser),
      /**
       * Volledig account (Beheer › Gebruikers › Nieuwe gebruiker): gebruikersnaam, weergavenaam, optioneel Discord-ID,
       * e-mail en quotum, rol, en toegang via een uitnodigingslink of een tijdelijk wachtwoord (beide maar één keer
       * terug). Een nieuwe admin → melding `admin_security` naar alle admins. CONFLICT `USERNAME_TAKEN` /
       * `DISCORD_ID_TAKEN`, TOO_MANY_REQUESTS `RATE_LIMITED`.
       */
      createAccount: mutation("admin", s.CreateAccountInput, s.CreateAccountResult),
      /**
       * Admin-recht geven of afnemen (users.is_admin, en bij afnemen ook admin_discord_ids). FORBIDDEN
       * `CANNOT_DEMOTE_OWNER`, `LAST_ADMIN` (zou geen andere actieve admin overlaten), `EMERGENCY_ACCOUNT`.
       */
      setAdmin: mutation("admin", byId.extend({ admin: z.boolean() }), s.Ok),
      /**
       * Nieuwe uitnodigingslink (opnieuw uitnodigen of wachtwoord resetten); eerdere open links vervallen.
       * `username` is verplicht als het account nog geen loginnaam heeft (BAD_REQUEST `USERNAME_REQUIRED`).
       * FORBIDDEN `BLOCKED` / `EMERGENCY_ACCOUNT`, TOO_MANY_REQUESTS `RATE_LIMITED`.
       */
      invite: mutation("admin", byId.extend({ username: s.LoginUsername.optional(), sendEmail: z.boolean().default(false) }), s.InviteLink),
      /** Trekt open uitnodigingen in. */
      revokeInvite: mutation("admin", byId, z.object({ revoked: z.number().int() })),
      /**
       * Tijdelijk wachtwoord (één keer terug): de gebruiker moet het bij de volgende login wijzigen; zijn sessies
       * worden beëindigd. `username` zoals bij `invite`. FORBIDDEN `EMERGENCY_ACCOUNT`, TOO_MANY_REQUESTS.
       */
      temporaryPassword: mutation("admin", byId.extend({ username: s.LoginUsername.optional() }), s.TemporaryPassword),
      setBlocked: mutation("admin", byId.extend({ blocked: z.boolean() }), s.Ok),
      resetTotp: mutation("admin", byId, s.Ok),
      /** Backup-login van een gebruiker (ook van de admin zelf). */
      getPasswordLogin: query("admin", byId, s.PasswordLoginStatus),
      /**
       * Aanzetten of wachtwoord resetten: het panel genereert een wachtwoord dat maar één keer terugkomt.
       * CONFLICT `USERNAME_TAKEN`; FORBIDDEN voor het noodaccount.
       */
      setPasswordLogin: mutation("admin", byId.extend({ username: s.LoginUsername }), z.object({ password: z.string(), status: s.PasswordLoginStatus })),
      disablePasswordLogin: mutation("admin", byId, s.PasswordLoginStatus),
      /** Passkeys van een gebruiker (aantal = lengte). */
      passkeys: query("admin", byId, z.array(s.Passkey)),
      /** Verwijdert alle passkeys van een gebruiker. */
      deletePasskeys: mutation("admin", byId, z.object({ deleted: z.number().int() })),
      /** Beëindigt alle sessies van een gebruiker. */
      revokeSessions: mutation("admin", byId, z.object({ revoked: z.number().int() })),
      /** null = geen quotum. */
      getQuota: query("admin", byId, s.QuotaInput.nullable()),
      setQuota: mutation("admin", byId.extend(s.QuotaInput.shape), s.Ok),
      /** Haalt het quotum weg; bestaande servers blijven. */
      clearQuota: mutation("admin", byId, s.Ok),
      /** Eigen DNS van een gebruiker: eigen limiet, pakketten, globale instelling en het effect. */
      getDnsAccess: query("admin", byId, s.DnsUserAccessAdmin),
      /**
       * Eigen limiet voor zones (users.max_dns_zones): null = geen eigen instelling (pakketten/globale instelling), 0 = geen
       * toegang. Bestaande zones blijven; zonder toegang worden ze alleen-lezen. NOT_FOUND `USER_NOT_FOUND`.
       */
      setDnsZones: mutation("admin", byId.extend({ maxZones: z.number().int().min(0).max(10_000).nullable() }), s.Ok),
    },

    /** Verbruik per gebruiker met een quotum (of met servers). */
    quotas: {
      usage: query("admin", s.PageInput, s.page(s.UserQuotaUsage)),
    },

    admins: {
      list: query("admin", none, z.array(z.object({ discordId: s.DiscordId, user: s.UserPublic.nullable(), addedBy: s.UserPublic.nullable(), addedAt: z.date(), isOwner: z.boolean() }))),
      add: mutation("admin", z.object({ discordId: s.DiscordId }), s.Ok),
      /** De eigenaar (OWNER_DISCORD_ID) kan niet weg: FORBIDDEN. */
      remove: mutation("admin", z.object({ discordId: s.DiscordId }), s.Ok),
    },

    databaseHosts: {
      list: query("admin", none, z.array(s.DatabaseHost)),
      create: mutation("admin", s.DatabaseHostInput, s.DatabaseHost),
      update: mutation("admin", byId.extend(s.DatabaseHostInput.extend({ port: z.number().int() }).partial().shape), s.DatabaseHost),
      delete: mutation("admin", byId, s.Ok),
      test: mutation("admin", byId, z.object({ ok: z.boolean(), error: z.string().nullable() })),
    },

    s3Targets: {
      list: query("admin", none, z.array(s.S3Target)),
      create: mutation("admin", s.S3TargetInput, s.S3Target),
      /** Weggelaten velden blijven; geheimen (sleutels, wachtwoord) alleen meesturen om ze te wijzigen. Een andere host/poort wist de SFTP-host-sleutel. */
      update: mutation("admin", byId.extend(s.S3TargetFields.extend({ kind: s.BackupLocationKind, region: z.string(), pathStyle: z.boolean(), ftpTls: z.boolean() }).partial().shape), s.S3Target),
      delete: mutation("admin", byId, s.Ok),
      /**
       * Schrijft, leest en verwijdert een testobject (niet-S3 via de lokale daemon). SFTP: legt bij de eerste geslaagde test de host-sleutel vast.
       * Met object lock: faalt (OBJECT_LOCK_NOT_ENABLED) als object lock niet op de bucket aan staat; `objectLock` true als het wel zo is.
       */
      test: mutation("admin", byId, z.object({ ok: z.boolean(), error: z.string().nullable(), hostKeyFingerprint: z.string().nullable().optional(), objectLock: z.boolean().nullable().optional() })),
    },

    /**
     * Versleuteling en hersteltests van backups. `createRecoveryKey` geeft de privésleutel één keer (het panel bewaart
     * alleen de publieke helft); CONFLICT RECOVERY_KEY_EXISTS als er al een is, tenzij `replace` (oude backups blijven
     * met de oude herstelsleutel te openen). `verifyNow`: hersteltest van één backup of een willekeurige recente op de
     * locatie; `kind` kiest volledige backups (standaard), mailbackups (`backupId` = backup-item) of incrementele
     * (restic check + proefherstel); CONFLICT NO_BACKUP_TO_VERIFY / VERIFY_BUSY.
     *
     * Sleutelrotatie (panelsleutel, los van de herstelsleutel): `rotateKey` maakt een nieuw sleutelpaar dat nieuwe
     * backups gebruiken; de oude privésleutel blijft versleuteld in de ring, zodat oude backups te herstellen en te
     * downloaden blijven (elke backup onthoudt zijn sleutel). `deleteKey` verwijdert een oude sleutel: CONFLICT
     * KEY_ACTIVE (de actieve sleutel) of KEY_IN_USE (een bewaarde server- of mailbackup heeft hem nog nodig),
     * NOT_FOUND KEY_NOT_FOUND. Herstel van een backup waarvan de sleutel ontbreekt: PRECONDITION_FAILED BACKUP_KEY_MISSING.
     */
    backupSecurity: {
      get: query("admin", none, s.BackupSecurity),
      update: mutation("admin", s.BackupSecurityUpdate, s.BackupSecurity),
      createRecoveryKey: mutation("admin", z.object({ replace: z.boolean().default(false) }), s.RecoveryKeyCreated),
      rotateKey: mutation("admin", none, s.BackupSecurity),
      deleteKey: mutation("admin", byId, s.BackupSecurity),
      verifyNow: mutation(
        "admin",
        z.object({ backupId: s.Id.optional(), s3TargetId: s.Id.optional(), kind: z.enum(["full", "mail", "incremental"]).default("full") }),
        z.object({ backupId: s.Id, kind: z.enum(["full", "mail", "incremental"]).default("full") }),
      ),
    },

    /**
     * Disaster recovery: panelbackups (docs/disaster-recovery.md). Eén versleuteld archief met database, panel.env,
     * daemon-state, MariaDB, certificaten en mail (geen serverbestanden), gemaakt door de daemon op de panelmachine
     * naar een backuplocatie. Fouten: PRECONDITION_FAILED `NO_RECOVERY_KEY` (eerst generateKey), `NO_S3_TARGET`,
     * `PANEL_BACKUP_NOT_LOCAL` (daemon zonder panel-checkout), CONFLICT `PANEL_BACKUP_RUNNING`, `BACKUP_NOT_COMPLETED`.
     */
    panelBackups: {
      overview: query("admin", none, s.PanelBackupOverview),
      /** Nieuwste eerst; lopende backups worden bij de daemon bijgewerkt. */
      list: query("admin", none, z.array(s.PanelBackup)),
      create: mutation("admin", z.object({ s3TargetId: s.Id.nullable().optional(), name: z.string().trim().max(100).optional() }), s.PanelBackup),
      cancel: mutation("admin", byId, s.Ok),
      /** Verwijdert het archief en de .sha256 van de locatie; `force` ook als dat mislukt. */
      delete: mutation("admin", byId.extend({ force: z.boolean().default(false) }), s.Ok),
      /** S3: presigned URL (10 min); SFTP/FTP/SMB: /api/panel-backups/<id>/download (sessie). */
      downloadUrl: mutation("admin", byId, z.object({ url: z.string(), expiresAt: z.date(), filename: z.string(), sha256: z.string().nullable(), md5: z.string().nullable().default(null) })),
      updateSettings: mutation("admin", s.PanelBackupSettings, s.PanelBackupSettings),
      /**
       * Nieuwe herstelsleutel: alleen in dit antwoord, nergens opgeslagen (het panel bewaart de publieke sleutel). Bestaat
       * er al een, dan `replace: true` (anders CONFLICT `RECOVERY_KEY_EXISTS`); oude backups hebben de oude sleutel nodig.
       */
      generateKey: mutation("admin", z.object({ replace: z.boolean().default(false) }), s.RecoveryKey),
      /** Controleert of een ingevoerde herstelsleutel bij de huidige publieke sleutel hoort (de sleutel wordt niet bewaard). */
      checkKey: mutation("admin", z.object({ key: z.string().trim().min(10).max(200) }), z.object({ matches: z.boolean(), fingerprint: z.string().nullable() })),
    },

    /** De eigen DNS-server (PowerDNS, compose-profiel `dns`) op de panelmachine. Zie docs/dns.md. */
    dnsServer: {
      status: query("admin", none, s.DnsServerStatus),
      /**
       * Aan: database `pdns` klaarzetten, de daemon start het profiel (deploy/dns-primary.sh enable), catalog zone en de primaire
       * in dns_nameservers. Uit: de containers stoppen (zones blijven in de database). PRECONDITION_FAILED
       * `DNS_NOT_CONFIGURED` zonder PDNS_API_KEY/PDNS_DB_PASSWORD.
       */
      setEnabled: mutation("admin", z.object({ enabled: z.boolean() }), s.DnsServerStatus),
      /** Alle zones opnieuw synchroniseren (panelrecords, NS-set, AXFR-rechten). */
      syncAll: mutation("admin", none, z.object({ zones: z.number().int(), errors: z.number().int() })),
      /** Alle nameservers (primaire + secundaires) met volgorde, voorstellen, env-override en wat bij de registrar moet. */
      nameservers: query("admin", none, s.DnsNameserverOverview),
      /**
       * Hostnamen, IP's, aan/uit (secundaires) en volgorde in één keer bewaren; daarna nameserversChanged() (NS-records,
       * glue in eigen zones, ALSO-NOTIFY, TSIG) en de secundaires halen hun configuratie opnieuw op. Zie DnsNameserversInput.
       */
      saveNameservers: mutation("admin", s.DnsNameserversInput, s.DnsNameserverOverview),
      /** Wie mag zones aanmaken (setting `dns_access`): alleen admins, gebruikers met toestemming (standaard) of iedereen. */
      setAccess: mutation("admin", s.DnsAccessSettings, s.DnsServerStatus),
    },

    dnsProviders: {
      list: query("admin", none, z.array(s.DnsProvider)),
      create: mutation("admin", z.object({ type: z.literal("cloudflare"), name: z.string().min(1), apiToken: z.string().min(1) }), s.DnsProvider),
      delete: mutation("admin", byId, s.Ok),
      refreshZones: mutation("admin", byId, s.DnsProvider),
    },

    activity: {
      search: query(
        "admin",
        s.PageInput.extend({ userId: s.Id.optional(), serverUuid: s.Uuid.optional(), action: z.string().optional() }),
        s.page(s.ActivityEntry),
      ),
    },

    imageUpdates: {
      list: query("admin", none, z.array(s.AdminImageRow)),
      /** Vraagt alle nodes nu te controleren op nieuwe images. */
      checkNow: mutation("admin", none, s.Ok),
    },

    /** Admin-brede Discord-webhook (alle crashes, node offline, SSL-fouten, ...). */
    notifications: {
      get: query("admin", none, s.WebhookStatus),
      set: mutation("admin", z.object({ url: s.WebhookUrl.nullable() }), s.WebhookStatus),
      test: mutation("admin", none, s.Ok),
    },

    /**
     * Panel bijwerken vanaf GitHub via de lokale daemon (deploy/upgrade.sh). `status` haalt eerst
     * origin op (de daemon doet `git fetch`), en voegt de CI-status per commit toe. `start` weigert
     * met PRECONDITION_FAILED: `UPDATES_DISABLED`, `UPGRADE_RUNNING`, `CI_NOT_GREEN`; `ref` = hex-sha of origin/main.
     */
    updates: {
      status: query("admin", z.object({ refresh: z.boolean().optional() }), s.UpdatesStatus),
      /** Zijbalk/dashboard: aantal panel-updates (origin wordt hooguit elke 6 uur opgehaald) en achterlopende nodes. */
      summary: query("admin", none, s.UpdatesSummary),
      start: mutation("admin", z.object({ ref: z.string().optional(), onlyIfCiGreen: z.boolean() }), z.object({ unit: z.string() })),
      setEnabled: mutation("admin", z.object({ enabled: z.boolean() }), s.Ok),
      /**
       * Nodes mee-updaten met het panel: daemonversie per node, laatste run (voortgang, log). `updateNode`/`updateAllNodes`
       * sturen de node POST /api/node-update met de panelversie; weigeren met PRECONDITION_FAILED `NO_PANEL_VERSION`,
       * `NODE_UPDATE_UNSUPPORTED` (oude daemon: handmatig commando), `NODE_UPDATE_RUNNING`, BAD_REQUEST `LOCAL_NODE`.
       */
      nodes: query("admin", none, s.NodeUpdatesOverview),
      updateNode: mutation("admin", byId, s.NodeUpdateRun),
      updateAllNodes: mutation("admin", none, z.object({ started: z.array(s.Id), skipped: z.array(z.object({ id: s.Id, reason: z.string() })) })),
      setNodeSettings: mutation("admin", s.NodeUpdateSettings, s.Ok),
    },

    /** SMTP voor e-mailmeldingen (Instellingen > E-mail). Het wachtwoord wordt nooit teruggegeven. */
    smtp: {
      get: query("admin", none, s.SmtpSettings),
      set: mutation("admin", s.SmtpInput, s.SmtpSettings),
      /** Stuurt een testmail; fouten komen terug in `error` (bv. verbinding geweigerd, login mislukt). */
      test: mutation("admin", z.object({ to: s.EmailAddress }), z.object({ ok: z.boolean(), error: z.string().nullable() })),
    },

    /** Pakketten. Verwijderen met lopende abonnementen → CONFLICT `PLAN_IN_USE` (zet hem dan onzichtbaar). */
    plans: {
      list: query("admin", none, z.array(s.Plan)),
      create: mutation("admin", s.PlanInput, s.Plan),
      update: mutation("admin", byId.extend(s.PlanInput.shape), s.Plan),
      delete: mutation("admin", byId, s.Ok),
    },

    subscriptions: {
      list: query("admin", s.PageInput.extend({ userId: s.Id.optional(), status: s.SubscriptionStatus.optional() }), s.page(s.Subscription)),
      /** Pakket gratis toekennen: maakt alle servers voor de gebruiker (zelfde node-keuze en "deels geleverd" als subscribe). */
      grant: mutation("admin", s.OrderInput.extend({ userId: s.Id }), s.SubscribeResult),
      /** Meteen beëindigen; `deleteServer` verwijdert ook alle servers, anders worden ze opgeschort. */
      cancel: mutation("admin", byId.extend({ deleteServer: z.boolean().default(false) }), s.Ok),
      /**
       * Deels geleverd: de nog niet geleverde servers opnieuw proberen. Geeft het abonnement terug (nog steeds
       * `delivery: partial` als het weer niet lukte; de fout staat per server). CONFLICT `SUBSCRIPTION_ENDED`.
       */
      retry: mutation("admin", byId, s.Subscription),
    },

    invoices: {
      list: query("admin", s.PageInput.extend({ userId: s.Id.optional(), status: s.InvoiceStatus.optional() }), s.page(s.Invoice)),
      /** Handmatig als betaald markeren (bv. bankoverschrijving); heft een opschorting door achterstand op. */
      markPaid: mutation("admin", byId, s.Invoice),
      void: mutation("admin", byId, s.Invoice),
    },

    /** Instellingen voor pakketten en facturatie (API-sleutels versleuteld; nooit terug, alleen een hint). */
    billing: {
      get: query("admin", none, s.BillingSettings),
      update: mutation("admin", s.BillingSettingsInput, s.BillingSettings),
    },

    /** Verbruik per gebruiker (alleen servers waarvan de gebruiker eigenaar is). */
    usage: {
      users: query("admin", s.PageInput.extend({ range: s.UsageRange.default("7d"), sort: s.UsageSort.default("disk"), search: z.string().trim().max(100).optional() }), s.page(s.UserUsageRow)),
      /** NOT_FOUND als de gebruiker niet bestaat. */
      user: query("admin", z.object({ userId: s.Id, range: s.UsageRange.default("7d") }), s.UsageReport),
    },

    /** Monitoring (Overzicht > Monitoring): cijfers nu en meetreeksen (14 dagen bewaard). */
    monitoring: {
      overview: query("admin", z.object({ range: s.MonitoringRange.default("24h") }), s.MonitoringOverview),
      /** Prometheus-endpoint /api/metrics: aan/uit, localhost zonder token, bearer-token (alleen de hash bewaard). */
      metricsSettings: query("admin", none, s.MetricsSettings),
      setMetricsSettings: mutation("admin", s.MetricsSettingsInput, s.MetricsSettings),
      /** Nieuw token; wordt maar één keer getoond. */
      regenerateMetricsToken: mutation("admin", none, z.object({ token: z.string() })),
      clearMetricsToken: mutation("admin", none, s.MetricsSettings),
    },

    /** Foutenoverzicht: crashes, mislukte jobs, daemonfouten en 5xx, gegroepeerd op soort en oorzaak. */
    errors: {
      list: query("admin", s.ErrorListInput, s.page(s.ErrorGroup)),
      get: query("admin", byId, s.ErrorGroupDetail),
      summary: query("admin", none, s.ErrorSummary),
      resolve: mutation("admin", z.object({ ids: z.array(s.Id).min(1).max(200) }), s.Ok),
      reopen: mutation("admin", byId, s.Ok),
    },

    /**
     * Systeemstatus: uitslagen van de check-registry (apps/web/server/system-status/, docs/system-status.md) per node,
     * per domein en voor het panel, plus de checklist na installatie (host-hardening via de daemon). Uitslagen zijn
     * gecachet (elke 15 min opnieuw); `run` controleert nu. Activiteitenlog `admin.system_status.<run|ignore|fix|checklist>`.
     */
    systemStatus: {
      list: query("admin", none, s.SystemStatusOverview),
      /** Nu controleren (alles, één check of één doel) en het nieuwe overzicht teruggeven. */
      run: mutation("admin", s.SystemStatusRunInput, s.SystemStatusOverview),
      /** Een uitslag negeren of weer meetellen. NOT_FOUND `CHECK_NOT_FOUND`. */
      ignore: mutation("admin", z.object({ key: z.string().max(300), ignored: z.boolean() }), s.Ok),
      /**
       * "Los dit op" voor een uitslag met `fixAction.kind = "action"`: voert de veilige actie uit en controleert die check
       * opnieuw. NOT_FOUND `CHECK_NOT_FOUND`, BAD_REQUEST `FIX_NOT_AVAILABLE`, DAEMON_UNREACHABLE.
       */
      fix: mutation("admin", z.object({ key: z.string().max(300) }), s.SystemCheckResult),
      /** Voor de banner "Doorloop de checklist" (licht: alleen de cache). */
      checklist: query("admin", none, s.SystemChecklistState),
      /** Banner verbergen (de pagina blijft). */
      dismissChecklist: mutation("admin", none, s.Ok),
    },

    /** Verbruiksalarmen: standaard voor servers zonder eigen instelling, en wat er nu actief is. */
    alarms: {
      defaults: query("admin", none, s.AlarmDefaults),
      setDefaults: mutation("admin", s.AlarmDefaults, s.AlarmDefaults),
      active: query("admin", none, z.array(s.ActiveAlarm)),
    },

    settings: {
      get: query("admin", none, s.Settings),
      update: mutation("admin", s.SettingsUpdate, s.Settings),
      /** Discord-koppeling (instellingen boven panel.env). Secret en bot-token worden nooit teruggegeven. */
      discord: query("admin", none, s.DiscordSettings),
      setDiscord: mutation("admin", s.DiscordSettingsInput, s.DiscordSettings),
      /** Probeert client-id/secret (client_credentials) en het bot-token bij Discord; weggelaten = bewaarde waarde. */
      testDiscord: mutation("admin", s.DiscordTestInput, s.DiscordTestResult),
      /** CurseForge-API-sleutel (versleuteld in settings, nooit terug naar de browser). */
      curseforge: query("admin", none, s.CurseforgeSettings),
      /** Opslaan controleert de sleutel bij CurseForge (BAD_REQUEST `CURSEFORGE_KEY_INVALID`, BAD_GATEWAY bij een storing). */
      setCurseforge: mutation("admin", s.CurseforgeSettingsInput, s.CurseforgeSettings),
      /** Functies aan/uit; de server dwingt ze af (FORBIDDEN `FEATURE_DISABLED: <functie>`). */
      features: query("admin", none, s.FeatureFlags),
      setFeatures: mutation("admin", s.FeatureFlags.partial(), s.FeatureFlags),
      /** Toegestane sleutels uit panel.env zoals het panel ze nu ziet. */
      panelEnv: query("admin", none, s.PanelEnvValues),
      /**
       * Schrijft de sleutels via de lokale daemon (PUT /api/panel-env) en laat de daemon ze toepassen; het panel
       * herstart daarna. BAD_REQUEST `INVALID_PANEL_ENV: <sleutel>`, PRECONDITION_FAILED `PANEL_ENV_NOT_LOCAL`.
       */
      setPanelEnv: mutation("admin", s.PanelEnvInput, s.PanelEnvResult),
    },
  },
} as const;

export type Contract = typeof contract;
