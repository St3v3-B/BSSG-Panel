# Mailserver (mailmodule)

Voor beheerders van de panel-machine. De mailmodule is een eigen mailserver naast het panel: Postfix (SMTP),
Dovecot (IMAP, ManageSieve), Rspamd (spamfilter, DKIM), ClamAV (virusscanner), Unbound (eigen DNS-resolver) en een
eigen Redis voor Rspamd. Alles draait als containers in dezelfde compose-stack als het panel, achter het
compose-profiel `mail`, en staat standaard **uit**. Domeinen, mailboxen en aliassen beheer je in het panel; Postfix en
Dovecot lezen ze direct uit de database van het panel, dus een nieuwe mailbox werkt meteen, zonder herstart.

Er is een eigen webmail op `https://$MAIL_HOSTNAME/` (zie [Webmail](#webmail)), een quarantaine met message trace
(zie [Quarantaine en message trace](#quarantaine-en-message-trace)), mailprogramma's vinden de instellingen zelf (zie
[Mailprogramma's automatisch instellen](#mailprogrammas-automatisch-instellen)) en het panel verwerkt
[DMARC-rapporten](#dmarc-rapporten). Tegen misbruik zijn er uitgaande limieten per mailbox, postscreen, blokkades na
mislukte logins, app-wachtwoorden met webmail-2FA en een relay-host (zie [Beveiliging tegen misbruik](#beveiliging-tegen-misbruik)).
Verder: [MTA-STS en TLS-rapporten](#mta-sts-en-tls-rapporten),
[gedeelde mailboxen en distributielijsten](#gedeelde-mailboxen-en-distributielijsten),
[mail importeren](#mail-importeren) van een oude provider, [mailboxen in de backups](#mailboxen-in-de-backups) en
[agenda en contacten](#agenda-en-contacten) (CalDAV/CardDAV, optioneel).

## Hoe het in elkaar zit

```
internet ──25──▶ panel-postfix ──milter──▶ panel-rspamd ──▶ panel-clamav
                     │   ▲ 465/587 (SASL)        │ └──▶ panel-mail-redis
                     │   └──────────────┐        └──▶ panel-unbound (DNS, blacklists)
                     │ LMTP             │ auth
                     ▼                  │
              panel-dovecot ◀───────────┘  ◀──993/4190── mailprogramma's
                     │
   panel-postgres ◀──┘ (views mail.v_*, rol mail_reader, alleen lezen; ook Postfix)
```

| Container | Image | Poorten op de host | Data (volume) |
|---|---|---|---|
| `panel-postfix` | eigen (`deploy/mail/postfix/`, Debian + Postfix 3.7) | 25, 465, 587 | `panel-postfix-spool` (wachtrij) |
| `panel-dovecot` | eigen (`deploy/mail/dovecot/`, Debian + Dovecot 2.3) | 993, 4190 | `panel-vmail` (alle mail) |
| `panel-rspamd` | `rspamd/rspamd` + kleine aanvulling | geen | `panel-rspamd-data`, `panel-mail-dkim` (DKIM-sleutels) |
| `panel-clamav` | `clamav/clamav` | geen | `panel-clamav-db` (virusdefinities) |
| `panel-unbound` | eigen (`deploy/mail/unbound/`) | geen | geen |
| `panel-mail-redis` | `redis:7-alpine` | geen | `panel-mail-redis` |
| `panel-radicale` | eigen (`deploy/mail/radicale/`, Debian + Radicale 3.1), alleen met het profiel `mail-dav` | geen | `panel-mail-dav` (agenda's en adresboeken) |

Netwerken: `panel-mail-db` (intern, zonder internet: alleen Postgres, Postfix en Dovecot) en `panel-mail` (de
mailcontainers onderling, met internet voor uitgaande mail, DNS en updates van ClamAV). Postgres hangt altijd aan
`panel-mail-db`, ook als de module uit staat (Compose kan de netwerken van een dienst niet van een profiel laten
afhangen); zonder mailcontainers zit daar verder niets op.

Alle mailcontainers, -netwerken en -volumes hebben de labels `panel.managed=true`, `panel.instance=main` en
`panel.role=mail`. De daemon doet er alleen `docker exec` in (doveadm, postqueue, postsuper, postconf, `mail-reload`
en de DKIM-bestanden in panel-rspamd) en zet het profiel aan of uit via `deploy/mail.sh enable|disable`.

Configuratie staat in `deploy/mail/` en wordt read-only in de containers gemount. Wachtwoorden en de hostnaam staan
nooit in die bestanden: de entrypoints vullen ze bij de start in vanuit de omgeving.

## Vereisten

- **Een vast publiek IP** waarop poort 25 in én uit open is. Veel thuis- en cloudproviders blokkeren uitgaand
  verkeer op poort 25: vraag het openzetten aan of gebruik een andere provider. De systeemcheck in het panel test dit.
- **Reverse DNS (PTR)** van dat IP naar `MAIL_HOSTNAME`. Dit stel je in bij de provider van het IP, niet in je
  DNS-zone.
- **Poorten 25, 465, 587, 993 en 4190** vrij op de host en open in de firewall. 80 en 443 heeft Caddy al.
- **Geheugen**: reken op ongeveer 2 GB extra, waarvan ClamAV zo'n 1,5 GB.
- `HTTP_MODE=direct` (Caddy op de eigen 80/443). Achter Nginx Proxy Manager (`HTTP_MODE=npm`) haalt Caddy geen
  certificaten; daar werkt de mailmodule in deze versie niet.

## Instellingen in `/etc/panel/panel.env`

| Variabele | Betekenis |
|---|---|
| `MAIL_HOSTNAME` | Hostnaam van de mailserver, bv. `mail.voorbeeld.nl`. Moet anders zijn dan `PANEL_DOMAIN` en `NODE_DOMAIN`. Leeg = mailmodule uit. |
| `MAIL_DB_PASSWORD` | Wachtwoord van de databaserol `mail_reader`. `install.sh` genereert het; het panel maakt of wijzigt de rol bij elke start. |
| `MAIL_MASTER_PASSWORD` | Wachtwoord van de Dovecot-master-user `panel-webmail`, waarmee de daemon voor de webmail namens een mailbox inlogt. `install.sh` genereert het (ook bij een upgrade). Leeg = geen master user, de webmail kan dan niet inloggen. |
| `MAIL_PUBLIC_IPV4`, `MAIL_PUBLIC_IPV6` | Publieke adressen voor de systeemcheck en de DNS-records. Leeg = automatisch bepalen. |
| `COMPOSE_PROFILES` | Bevat `mail` als de mailstack aan staat en `mail-dav` als agenda en contacten aan staan. Zet je niet zelf: `deploy/mail.sh` (en dus de knoppen in het panel) houdt het bij. |
| `MAIL_IMPORT_IMAGE` | Image met imapsync voor [mail importeren](#mail-importeren). Leeg = de vaste versie van de daemon (`gilleslamiral/imapsync:2.326`). |
| `MAIL_DAV_URL` | Waar het panel Radicale leest voor de webmail. Leeg = `http://radicale:5232` (netwerk `panel-frontend`). |

## Aanzetten

1. Zet de PTR (reverse DNS) van het IP bij je hoster op `MAIL_HOSTNAME`. De andere records zet het panel zelf als de zone
   op de eigen DNS of in een gekoppelde Cloudflare-zone staat (zie [Records worden automatisch gezet](#records-worden-automatisch-gezet));
   anders zet je de A/AAAA van `MAIL_HOSTNAME` met de hand.
2. Zet `MAIL_HOSTNAME` in `/etc/panel/panel.env` en draai de installatie opnieuw, zodat Caddy het certificaat haalt
   en panel en daemon de nieuwe waarde zien:

   ```
   sudo sed -i 's/^MAIL_HOSTNAME=.*/MAIL_HOSTNAME=mail.voorbeeld.nl/' /etc/panel/panel.env
   sudo deploy/install.sh --non-interactive
   ```

   (Of in één keer: `sudo MAIL_HOSTNAME=mail.voorbeeld.nl deploy/install.sh --non-interactive`.)
   Zonder shell kan het ook in het panel: de stap **Mail** van de installatiewizard of de kaart **Hostnaam van de mailserver** in
   **Admin > Instellingen** schrijft `MAIL_HOSTNAME` (en `MAIL_PUBLIC_IPV4`/`MAIL_PUBLIC_IPV6`) via de daemon naar `panel.env`
   (`deploy/panel-env-apply.sh` maakt panel en Caddy daarna opnieuw aan; het panel is even weg).
3. Open in het panel **Admin > Mail** en draai de systeemcheck. Als alle verplichte checks groen zijn, zet je de
   mailserver aan. Het panel laat de daemon dan `deploy/mail.sh enable` uitvoeren, zet alle mailrecords (de mailserver en
   bestaande maildomeinen) en toont een samenvatting: "X records automatisch gezet, Y zelf te doen (waaronder de PTR bij je
   hoster)".

**Uitzetten** vraagt eerst of de DNS-records van het panel weg moeten (standaard ja). Dan haalt het panel alleen de
mailrecords weg die het zelf zette, op de eigen DNS en in Cloudflare; records die je zelf toevoegde (of die er al precies
zo stonden voordat het panel ze overnam) blijven staan. Tot de volgende **aanzetten** zet het panel geen mailrecords meer.

Met de hand kan het ook (zonder systeemcheck):

```
sudo deploy/mail.sh enable     # COMPOSE_PROFILES=…,mail in panel.env, images bouwen, containers starten
sudo deploy/mail.sh status     # docker compose ps van de mailcontainers
sudo deploy/mail.sh disable    # containers stoppen; alle mail blijft in de volumes
```

`enable` bouwt en start alleen de mailcontainers (`--no-deps`) en maakt Caddy opnieuw aan als zijn mailsite
veranderd is; de rest van de stack blijft ongemoeid. Na `disable` blijven de containers gestopt, ook na een reboot
of een panel-update: `install.sh` en `upgrade.sh` starten het profiel `mail` alleen als het in `COMPOSE_PROFILES`
staat **en** `MAIL_HOSTNAME` gezet is.

## DNS

### Records worden automatisch gezet

Het panel zet de mailrecords zelf, zonder overtypen (`apps/web/server/mail/dns-auto.ts`). Per record kijkt het waar de naam
staat:

1. in een zone op de **eigen DNS** van het panel ([dns.md](dns.md#records-the-panel-manages)): het panel zet hem daar;
2. anders in een zone van een **gekoppelde Cloudflare-provider** (Admin > Instellingen > DNS-providers): het panel zet hem
   via de API, zonder proxy (oranje wolk uit; die werkt niet voor SMTP/IMAP), en onthoudt welke records van hem zijn
   (`mail_cloudflare_records`);
3. anders zet je hem **zelf**: het scherm toont de records met kopieerknoppen en controleert ze live.

Wat er gezet wordt:

| Set | Records | Wanneer |
|---|---|---|
| Mailserver | A/AAAA van `MAIL_HOSTNAME` naar `MAIL_PUBLIC_IPV4/6`, SPF van de host (`v=spf1 a -all`, voor HELO en bounces), en per extern maildomein de DMARC-autorisatie `<domein>._report._dmarc.<MAIL_HOSTNAME>` | bij aanzetten, bij elke start van het panel (dus na een nieuwe `MAIL_HOSTNAME` of nieuwe IP's) en elk kwartier |
| Maildomein | MX, SPF, DKIM (selector uit de actieve sleutel), DMARC, MTA-STS (`_mta-sts` + `mta-sts.`), TLS-RPT, autoconfig/autodiscover, SRV `_autodiscover`/`_imaps`/`_submissions`, en CalDAV/CardDAV-SRV als die aan staan | bij toevoegen, verifiëren, DKIM-rotatie, MTA-STS-wijziging, bij aanzetten, en elk kwartier (dus ook als het domein later op de eigen DNS of in Cloudflare komt) |

**PTR (reverse DNS)** kan het panel niet zetten: die hoort bij de eigenaar van het IP. Admin > Mail > **DNS van de
mailserver** toont de juiste waarde en controleert hem via 1.1.1.1 en 8.8.8.8.

**Botsingen** worden nooit stil overschreven. Staat er al een MX naar een andere provider, een eigen SPF of DMARC, of een
CNAME op een naam waar het panel iets wil, dan meldt het scherm de botsing met de keuze **Vervangen** (de botsende eigen
records weg, die van het panel erin; `replaceDnsConflicts`, activiteitenlog `mail.domain.dns_replace`) of **Mijn records
houden**. In Cloudflare kan alleen een admin vervangen (het token is van de beheerder). Een record dat er al precies goed
stond neemt het panel over; bij verwijderen blijft zo'n record staan.

**Weghalen**: een maildomein verwijderen haalt alleen de records van het panel voor dat domein weg (eigen DNS en
Cloudflare); uitzetten met "records weghalen" alles van het panel. Een Cloudflare-koppeling verwijderen haalt eerst de
mailrecords van het panel uit die zones.

**Status in het scherm**: op het tabblad DNS van een maildomein (admin en klant) en bij de mailserver staat "DNS:
automatisch gezet via eigen DNS / Cloudflare" of "zet deze records zelf", per record een badge (eigen DNS, Cloudflare,
zelf zetten, botsing), de live-check per record en de knop **Records opnieuw zetten** (`mail.domains.syncDns`,
`myMail.domains.syncDns`, `mail.dns.sync`).

### Met de hand

Zonder eigen DNS of Cloudflare zet je de records zelf. Voor de mailserver zelf (eenmalig; voorbeeld `mail.voorbeeld.nl` op `203.0.113.10`):

| Record | Naam | Waarde |
|---|---|---|
| A | `mail.voorbeeld.nl` | `203.0.113.10` |
| AAAA | `mail.voorbeeld.nl` | je IPv6-adres (alleen als je IPv6 hebt, en dan ook PTR voor IPv6) |
| PTR | `10.113.0.203.in-addr.arpa` | `mail.voorbeeld.nl` (bij de provider van het IP) |
| TXT | `mail.voorbeeld.nl` | `v=spf1 a -all` (aanbevolen: SPF voor HELO en bounces) |

Op de eigen DNS of in Cloudflare zet het panel de records hieronder zelf (zie boven). Domeinbeheerders met het recht `dns`
mogen op de eigen DNS de mailrecords bewerken.

Per maildomein (het panel toont ze met een kopieerknop en controleert ze live):

| Record | Naam | Waarde |
|---|---|---|
| MX | `voorbeeld.nl` | `10 mail.voorbeeld.nl` |
| TXT (SPF) | `voorbeeld.nl` | `v=spf1 mx -all` |
| TXT (DKIM) | `dkim._domainkey.voorbeeld.nl` | `v=DKIM1; k=rsa; p=…` (het panel maakt de sleutel) |
| TXT (DMARC) | `_dmarc.voorbeeld.nl` | `v=DMARC1; p=none; rua=mailto:dmarc-reports@mail.voorbeeld.nl` |

Begin DMARC met `p=none` en ga naar `p=quarantine` (en later `p=reject`) als de
[DMARC-rapporten](#dmarc-rapporten) dat aanraden. Voor domeinen buiten het domein van `MAIL_HOSTNAME` is nog een
autorisatierecord nodig; zie daar.

Aanbevolen, niet verplicht (het panel toont ze apart onder "Automatisch instellen in mailprogramma's"; ze tellen niet
mee voor de DNS-status of de verificatie):

| Record | Naam | Waarde | Voor |
|---|---|---|---|
| CNAME | `autoconfig.voorbeeld.nl` | `mail.voorbeeld.nl` | Thunderbird |
| CNAME | `autodiscover.voorbeeld.nl` | `mail.voorbeeld.nl` | Outlook |
| SRV | `_autodiscover._tcp.voorbeeld.nl` | `0 1 443 mail.voorbeeld.nl` | Outlook (als `autodiscover.` niet werkt) |
| SRV | `_imaps._tcp.voorbeeld.nl` | `0 1 993 mail.voorbeeld.nl` | RFC 6186 (o.a. Apple Mail, K-9) |
| SRV | `_submissions._tcp.voorbeeld.nl` | `0 1 465 mail.voorbeeld.nl` | RFC 8314 |

In plaats van een CNAME mag ook een A-record naar hetzelfde IP; het panel keurt beide goed.

Staat [agenda en contacten](#agenda-en-contacten) aan, dan komen er twee aanbevolen SRV-records bij (RFC 6764):

| Record | Naam | Waarde | Voor |
|---|---|---|---|
| SRV | `_caldavs._tcp.voorbeeld.nl` | `0 1 443 mail.voorbeeld.nl` | Agenda-apps (CalDAV) |
| SRV | `_carddavs._tcp.voorbeeld.nl` | `0 1 443 mail.voorbeeld.nl` | Contacten-apps (CardDAV) |

MTA-STS en TLS-RPT (aanbevolen, apart in het panel; zie [MTA-STS en TLS-rapporten](#mta-sts-en-tls-rapporten)):

| Record | Naam | Waarde |
|---|---|---|
| TXT | `_mta-sts.voorbeeld.nl` | `v=STSv1; id=<id uit het panel>` (alleen met modus testen of afdwingen) |
| CNAME | `mta-sts.voorbeeld.nl` | `mail.voorbeeld.nl` (of een A-record naar hetzelfde IP) |
| TXT | `_smtp._tls.voorbeeld.nl` | `v=TLSRPTv1; rua=mailto:tls-reports@mail.voorbeeld.nl` |

## Poorten

| Poort | Dienst | Waarvoor |
|---|---|---|
| 25 | Postfix (postscreen, dan SMTP) | Mail van andere mailservers. Geen inloggen; geen relay. |
| 465 | Postfix (submissions) | Versturen vanuit mailprogramma's, TLS vanaf het begin, inloggen verplicht. |
| 587 | Postfix (submission) | Versturen vanuit mailprogramma's, STARTTLS verplicht, inloggen verplicht. |
| 993 | Dovecot (IMAPS) | Mail lezen. |
| 4190 | Dovecot (ManageSieve) | Filterregels beheren (STARTTLS verplicht). |
| 10025 | Postfix (intern) | Niet gepubliceerd. Automatische antwoorden van Dovecot (Sieve-afwezigheidsmelding, redirect); alleen vanaf het netwerk `panel-mail`, niet vanaf de host. |

Instellingen voor een mailprogramma: server `MAIL_HOSTNAME`, gebruikersnaam = het volledige mailadres, IMAP 993
(SSL/TLS), SMTP 465 (SSL/TLS) of 587 (STARTTLS), wachtwoord = het mailboxwachtwoord of een app-wachtwoord.

Beveiliging, kort: alleen TLS 1.2 en hoger; inloggen nooit zonder TLS; relayen alleen na inloggen
(`mynetworks` is alleen loopback); je kunt alleen versturen als je eigen adres of een alias die naar jouw mailbox
gaat (`smtpd_sender_login_maps` op `mail.v_senders`); wachtwoorden als Argon2id-hash; uitgaande limieten, postscreen en
blokkades na mislukte logins (zie [Beveiliging tegen misbruik](#beveiliging-tegen-misbruik)).

## Mailprogramma's automatisch instellen

Vult iemand in Outlook of Thunderbird alleen zijn adres en wachtwoord in, dan haalt het programma de instellingen zelf
op: IMAP 993 (SSL/TLS), SMTP 465 (SSL/TLS) of 587 (STARTTLS), server `MAIL_HOSTNAME`, gebruikersnaam het volledige
adres. Alleen voor maildomeinen die **bestaan, actief zijn en geverifieerd**; voor elk ander domein antwoordt het panel
precies hetzelfde als op een ongeldige vraag (404, of bij autodiscover één vaste foutmelding), zonder iets over het
domein.

| Programma | Waar | Wat |
|---|---|---|
| Thunderbird | `https://autoconfig.<domein>/mail/config-v1.1.xml?emailaddress=…` en `https://$MAIL_HOSTNAME/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=…` | `config-v1.1.xml` |
| Outlook | `POST https://autodiscover.<domein>/autodiscover/autodiscover.xml` (ook `/Autodiscover/Autodiscover.xml`), en via SRV `_autodiscover._tcp` op `MAIL_HOSTNAME` | POX-autodiscover (schema `outlook/responseschema/2006a`; ActiveSync niet) |
| Apple Mail (iOS/macOS) | `https://$MAIL_HOSTNAME/apple/mail.mobileconfig?email=…`, en in het panel bij **Mailprogramma's** | configuratieprofiel zonder wachtwoord (niet ondertekend; het apparaat vraagt het wachtwoord bij installeren) |

Zo werkt het:

- **Certificaten zonder on-demand TLS.** Het panel geeft de daemon elke scheduler-tik (bij een wijziging, en elk uur
  opnieuw) de set actieve, geverifieerde domeinen waarvan bij de laatste DNS-controle `autoconfig.<domein>` of
  `autodiscover.<domein>` naar deze server wees (`PUT /api/mail/autoconfig`; zonder dat record zou Caddy steeds
  vergeefs een certificaat aanvragen). Via `MAIL_HOSTNAME` (well-known, SRV) werkt het ook zonder die records. De daemon bewaart hem
  (`$DATA_DIR/state/mail-autoconfig.json`) en zet per domein twee dynamische Caddy-routes, `autoconfig.<domein>` en
  `autodiscover.<domein>`, naar het panel (`panel:3000`). Caddy haalt alleen voor die hostnamen een certificaat. Een
  domein dat wegvalt (verwijderd, inactief) verliest zijn routes. Heeft een website al een route op zo'n hostnaam, dan
  gaat die voor.
- **Alleen `HTTP_MODE=direct`.** Achter Nginx Proxy Manager of een relay haalt deze Caddy geen certificaten; de daemon
  bewaart de set dan wel, maar zet geen routes. `MAIL_HOSTNAME` zelf werkt altijd (de webmail-site,
  `deploy/caddy/mail/on-site.caddy`): daar gaan de autoconfig-paden voor de webmail.
- **Alleen deze paden.** Op `autoconfig.<domein>`/`autodiscover.<domein>` geeft het panel voor alles behalve de
  autoconfig-paden 404 (`apps/web/server/proxy.ts`); panel, API en webmail zijn daar niet bereikbaar.
- **Veilig parsen.** De autodiscover-body is maximaal 16 KB (groter: 413). Er is geen XML-parser met entiteiten: een
  vraag met `DOCTYPE`, `ENTITY`, `CDATA` of processing instructions wordt geweigerd, en alleen het element
  `EMailAddress` wordt gelezen.
- Antwoorden over een domein worden een minuut gecachet; een net geverifieerd domein werkt dus na hooguit een minuut.
  De routes volgen na de DNS-controle (elk uur, of direct met "Opnieuw controleren") en de volgende tik, plus de
  certificaatuitgifte.

Testen vanaf een andere machine:

```
curl -s 'https://autoconfig.voorbeeld.nl/mail/config-v1.1.xml?emailaddress=info@voorbeeld.nl'
curl -s -X POST -H 'Content-Type: text/xml' https://mail.voorbeeld.nl/autodiscover/autodiscover.xml --data \
  '<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006"><Request><EMailAddress>info@voorbeeld.nl</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>'
```

## Webmail

De webmail draait op `https://$MAIL_HOSTNAME/` (dus niet op het panel-domein). Caddy (`deploy/caddy/mail/on-site.caddy`)
stuurt alles naar het panel (`panel:3000` op het netwerk `panel-frontend`) met de header `X-Panel-Site: webmail`;
`header_up` overschrijft een header die de browser zelf meestuurt, en de panel- en node-sites verwijderen een
binnenkomende `X-Panel-Site` altijd (`header_up -X-Panel-Site`). Het panel laat op die site alleen `/webmail/**` en
`/api/webmail/**` toe. De live-updates gaan via de daemon: `wss://$NODE_DOMAIN/api/webmail/ws`.

Gebruikers loggen in met hun mailadres en mailboxwachtwoord (het panel controleert dat). Daarna praat de daemon
namens hen met Dovecot en Postfix, als **master user**:

| | |
|---|---|
| Gebruikersnaam | `<mailadres>*panel-webmail` (bv. `alice@voorbeeld.nl*panel-webmail`; scheidingsteken `*`) |
| Wachtwoord | `MAIL_MASTER_PASSWORD` |
| IMAP | `127.0.0.1:993` (`MAIL_IMAP_ADDR`), TLS met ServerName = `MAIL_HOSTNAME`; `MAIL_IMAP_INSECURE=1` alleen zolang er een zelfondertekend noodcertificaat is. Capabilities o.a. IDLE, UIDPLUS, MOVE, SPECIAL-USE, LIST-EXTENDED, LIST-STATUS; max. 20 verbindingen per mailbox per IP |
| Versturen | `127.0.0.1:587` (`MAIL_SUBMISSION_ADDR`), STARTTLS, SASL PLAIN met dezelfde gebruikersnaam |
| Waarvandaan | alleen loopback en de gateway van het Docker-netwerk `panel-mail` (= processen op de host via de gepubliceerde poorten). Anders weigert Dovecot ook met het goede wachtwoord. Aanpasbaar met `MAIL_MASTER_ALLOW_NETS` (komma-gescheiden CIDR's, alleen in de omgeving van `panel-dovecot`). |

Hoe het werkt: de entrypoint van `panel-dovecot` schrijft `/etc/dovecot/master-users` (in de container, `0640`,
SHA512-CRYPT-hash, nooit in de repo). Dovecot controleert eerst het master-wachtwoord en daarna (`pass = yes`) of de
mailbox in de database bestaat en actief is. Na het inloggen is de sessie gewoon die van de mailbox: Dovecot geeft
aan Postfix `user=<mailadres>` terug, dus `reject_sender_login_mismatch` en `smtpd_sender_login_maps` gelden voor de
echte mailbox (de webmail kan alleen versturen als het eigen adres of een eigen alias), en Rspamd ondertekent met
DKIM zoals bij elke ingelogde gebruiker. In de log van Postfix staat `sasl_username=<mailadres>`; in die van Dovecot
`Master user logging in as <mailadres>`.

Let op: Docker stuurt sommige verbindingen van buiten (bv. IPv6 naar een IPv4-container via `docker-proxy`) ook met
het gateway-adres door. `allow_nets` is dus een extra slot, geen vervanging van het (lange, gegenereerde) wachtwoord.

Wat de daemon verder gebruikt (allemaal `docker exec`, zoals de rest van de mailmodule):

```
docker exec -i panel-rspamd rspamc learn_spam < bericht.eml     # of learn_ham; controller op localhost, geen wachtwoord
docker exec -i panel-dovecot doveadm sieve put -u <adres> vacation < vacation.sieve   # -a: meteen activeren
docker exec panel-dovecot doveadm sieve activate -u <adres> vacation
docker exec panel-dovecot doveadm sieve deactivate -u <adres>
docker exec panel-dovecot doveadm sieve get -u <adres> vacation
docker exec panel-dovecot doveadm sieve list -u <adres>          # "vacation ACTIVE"
docker exec panel-dovecot doveadm sieve delete -u <adres> vacation   # alleen als het niet actief is
```

Sieve-extensies `vacation`, `date` en `relational` staan aan (afwezig van/tot met `currentdate`). Het automatische
antwoord gaat via Postfix-poort 10025 (intern, alleen voor het netwerk `panel-mail`) en Rspamd, met DKIM.
Elke mailbox heeft automatisch de mappen `Drafts`, `Sent`, `Junk`, `Trash` en `Archive` (met SPECIAL-USE-vlag en
geabonneerd). Dovecot zet bij het opslaan de vlag `$HasAttachment` of `$HasNoAttachment`
(`mail_attachment_detection_options = add-flags`).

## Certificaat

Caddy haalt het certificaat voor `MAIL_HOSTNAME`, net als voor het panel. Daarvoor heeft de Caddyfile de regel
`import /etc/caddy/mail/{$MAIL_CADDY}-site*.caddy`: compose zet `MAIL_CADDY=on` zodra `MAIL_HOSTNAME` gezet is, en
dan wordt `deploy/caddy/mail/on-site.caddy` (een site voor `MAIL_HOSTNAME` met een eenvoudige pagina) geladen.
Zonder `MAIL_HOSTNAME` matcht het patroon niets en verandert er aan Caddy niets. De A-record van `MAIL_HOSTNAME` moet
naar deze machine wijzen en poort 80/443 moet bereikbaar zijn.

Postfix en Dovecot mounten het volume `panel-caddy-data` read-only en lezen
`/data/caddy/certificates/<uitgever>/<MAIL_HOSTNAME>/<MAIL_HOSTNAME>.{crt,key}`. Is er nog geen certificaat (de eerste
minuten), dan starten ze met een zelfondertekend noodcertificaat.

**Zonder Caddy-herstart** (daemon, `daemon/internal/mail/certwatch.go`, elke minuut):

- Caddy wordt opnieuw aangemaakt zodra `MAIL_HOSTNAME` gezet wordt, tegelijk met het panel; de A-record van
  `MAIL_HOSTNAME` zet het panel pas daarna (of de beheerder later). De eerste aanvragen van Caddy mislukken dan en Caddy
  wacht steeds langer voor een nieuwe poging (1, 2, 2, 5, 10 … minuten, tot 6 uur). Serveert Caddy nog geen geldig
  certificaat terwijl de A/AAAA van `MAIL_HOSTNAME` (gevraagd aan 1.1.1.1, niet `/etc/hosts`) naar deze machine wijst, dan
  laat de daemon Caddy zijn config ongewijzigd opnieuw laden via de admin-API (`POST /load` met
  `Cache-Control: must-revalidate`); Caddy vraagt het certificaat dan meteen aan. Hooguit na 2, 5, 10, 30 en daarna
  elke 60 minuten; een handmatige systeemcheck ("opnieuw controleren" in de wizard) zet die wachttijd terug. Alleen met
  `HTTP_MODE=direct`.
- Verandert het certificaat dat Caddy voor `MAIL_HOSTNAME` serveert (eerste uitgifte of vernieuwing), dan draait de daemon
  meteen `mail-reload` in Postfix en Dovecot. Daarnaast blijft de dagelijkse reload vanuit het panel. Met de hand:

```
sudo deploy/mail.sh reload    # = docker exec panel-postfix mail-reload; idem panel-dovecot, panel-rspamd
```

## DKIM

Het panel maakt per domein een RSA-2048-sleutel (selector `dkim`) en geeft hem aan de daemon, die hem in het volume
`panel-mail-dkim` zet (`/var/lib/rspamd/dkim/<domein>.<selector>.key`, plus een regel `<domein> <selector>` in
`selectors.map`) en Rspamd herlaadt. Rspamd ondertekent alle mail van ingelogde gebruikers voor domeinen met een
sleutel (`use_domain = header`: het domein uit de From-regel).

## Afzendernaam

Bij ingelogd versturen (465/587, ook de webmail) zet de mailserver de naam van de mailbox uit het panel
(`mail.mailboxes.name`) in de From-regel, als de From-regel het eigen adres of een eigen alias bevat (gelijk aan de
login of aan de envelope-afzender, die Postfix al tegen `mail.v_senders` controleerde) en het programma zelf geen
naam meegaf (of de naam gelijk is aan het adres): `From: "Alice" <alice@voorbeeld.nl>`, bij niet-ASCII als
RFC 2047 (`=?UTF-8?B?…?=`). Een eigen naam van het mailprogramma blijft staan; een mailbox zonder naam ook.

Zo werkt het: Postfix zoekt bij `MAIL FROM` met `check_sasl_access` (`postfix/pgsql/display_names.cf`, view
`mail.v_display_names`) de naam van de ingelogde mailbox op en zet hem als `X-Panel-Sender-Name: b64:<base64>`
bovenaan het bericht. Rspamd (`rspamd/rspamd.local.lua`, prefilter `PANEL_SENDER_NAME`) herschrijft From en haalt
die header weg (ook uit binnenkomende mail, zodat niemand hem kan meesturen). Omdat dat een prefilter is en de
DKIM-ondertekening een gewone regel, ondertekent Rspamd altijd het al herschreven bericht; `lua_mime.modify_headers`
past zowel Rspamd's eigen kopie als het milter-antwoord aan Postfix aan, dus het afgeleverde bericht klopt met de
handtekening. `deploy/test/mail-stack.sh` controleert de DKIM-handtekening van elk afgeleverd bericht.

## Mailhosting voor klanten

Een gewone panelgebruiker kan zijn eigen maildomeinen, mailboxen en aliassen beheren op de pagina **Mail** (alleen
zichtbaar als hij mailhosting heeft of [domeinbeheerder](#domeinbeheerders) is). De limieten komen uit:

1. een **eigen instelling** van de admin (Admin > Gebruikers > gebruiker > Mail: aan/uit, domeinen, mailboxen, aliassen,
   opslag in MB), en anders
2. de **pakketten** van de gebruiker: elk pakket heeft mail-limieten (Admin > Pakketten, 0 = geen mail); die van alle
   lopende abonnementen (`active`, `past_due`) tellen op.

Zonder een van beide (of met de eigen instelling op uit) heeft de gebruiker geen mail. Opslag = de som van de quota van
alle mailboxen in zijn domeinen (toegewezen ruimte); het werkelijke gebruik (Dovecot) staat ernaast. `postmaster@` en
`abuse@` maakt het panel zelf bij de eerste mailbox en tellen niet mee. Een lagere quota verwijdert niets, maar
groeien kan dan niet meer. Ook een admin blijft in een domein met een eigenaar binnen de quota van die eigenaar.

**Eigendom bewijzen.** Een klantdomein werkt pas nadat de klant een TXT-record `_bssg-verify.<domein>` met de
waarde `bssg-verify=<token>` heeft gezet (het panel toont het als eerste stap). Tot dan staat het domein in geen
enkele view (`mail.v_*`), dus Postfix en Dovecot kennen het niet; er gaat geen DKIM-sleutel naar Rspamd en er kunnen
geen mailboxen of aliassen in. Ongeverifieerde domeinen verdwijnen na 7 dagen. Een admin kan een domein ook met de
hand als geverifieerd markeren.

**Verificatie gaat vanzelf.** Net als bij [websites](websites.md#domains-and-ssl) controleert het panel ongeverifieerde
maildomeinen zelf (`apps/web/server/auto-verify.ts`, alleen met `MAIL_HOSTNAME`): de eerste 15 minuten elke minuut, daarna
elke 5 minuten tot 24 uur, daarna elk uur, met dezelfde controle als **Controleer nu**. Klopt het record, dan is het domein
actief (in de views, DKIM naar de daemon), staat `mail.domain.verify` met `auto: true` in het log en krijgt de eigenaar de
melding **Domein actief** (`domain_active`). Omdat een ongeverifieerd domein na 7 dagen verdwijnt, stopt de controle dan ook
(`activation.expiresAt`). In de lijst staat tot dan de oranje badge **Nog niet actief, wacht op DNS**; de lijst ververst
vanzelf. Verdwijnt het record later, dan blijft het domein actief. Het panel-, node- en maildomein (met subdomeinen), bekende freemail-domeinen en
domeinen die al bestaan kan een klant niet toevoegen.

Admin > Mail > Domeinen toont de eigenaar per domein, filtert erop en kan hem wijzigen (het domein moet dan met inhoud
in de quota van de nieuwe eigenaar passen). Was de nieuwe eigenaar domeinbeheerder van dat domein, dan vervalt die rol.

### Domein uit je eigen DNS

Heeft de gebruiker al domeinen in het panel, dan staan ze bovenaan **Maildomein toevoegen** als kaarten onder **Jouw
domeinen** (`myMail.domainSuggestions`, code in `apps/web/server/mail/suggestions.ts`). Eén klik voegt het maildomein
toe via de gewone `myMail.domains.create`; het invoerveld blijft eronder voor andere domeinen. Zonder zulke domeinen
(of zonder mailrechten) is er alleen het invoerveld.

Wat in de lijst komt (domeinen die nog geen maildomein zijn, ook niet van een ander, en die een klant mag toevoegen):

| Bron | Domein |
|---|---|
| Eigen zone | een actieve zone op de [eigen DNS](dns.md) waarvan de gebruiker eigenaar is |
| Gedeelde zone | een actieve zone van een ander waarop de gebruiker de rol beheren heeft (zie de rechten in [dns.md](dns.md#zones)) |
| Website | de apex van elke hostnaam van zijn websites en gameservers (`www.klant.nl` → `klant.nl`) |
| Subdomein van je mail | een hostnaam van een site onder een eigen geverifieerd maildomein (`shop.klant.nl` onder `klant.nl`) |

Per domein een badge:

- **Eigen DNS: records gaan vanzelf**: het domein ligt in zo'n zone. Het panel zet direct MX, SPF, DKIM, DMARC, MTA-STS,
  TLS-RPT en autoconfig/autodiscover in de zone (zie [dns.md](dns.md#records-the-panel-manages)); na de klik toont de
  wizard **Mail is klaar** met de records en de controle.
- **Al geverifieerd**: een geverifieerde zone, website of maildomein van de gebruiker dekt het al (`coveredForOwner`
  in `domain-verify.ts`), of het ligt in een gedeelde zone met de rol beheren (wie de records mag zetten, kan ook het
  TXT-record zetten). Het maildomein is dan meteen actief: geen TXT-stap, en DKIM gaat meteen naar de daemon.
- **Records zelf zetten**: het bestaande scherm met eerst het TXT-record en daarna de mailrecords.

**Botsende records.** Wijst een bestaande MX naar een andere provider (of staat er op eigen DNS een eigen SPF of DMARC),
dan krijgt de kaart **Bestaande mailrecords** en vraagt een klik eerst om een keuze. Op eigen DNS: *vervangen*
(`myMail.domains.replaceDnsConflicts` haalt na het aanmaken de eigen waarden weg die met de mailrecords botsen, zodat het
panel de zijne zet; activiteitenlog `mail.domain.dns_replace`), *toevoegen en mijn records houden* (het panel meldt het
conflict op de zonepagina, zoals altijd) of annuleren. Buiten eigen DNS controleert het panel alleen de MX via
1.1.1.1/8.8.8.8 (hoogstens 25 domeinen per keer) en waarschuwt het; de gebruiker past de MX zelf aan.

**Beveiliging.** De lijst is alleen gemak. `myMail.domains.create` controleert alles opnieuw: mailrechten en quota,
verboden en bezette namen, en of het domein al bewezen is. Een domein van een ander (zonder rol op zijn zone) blijft een
gewoon ongeverifieerd domein met de TXT-stap.

**Vanaf de zonepagina.** Op een actieve zone toont de DNS-pagina voor de eigenaar of een beheerder met mailrechten de knop
**Mail aanzetten voor dit domein** (hetzelfde als de kaart). Is mail al actief, dan staat er een link naar het
maildomein.

**Admin.** Admin > Mail > Domein toevoegen toont dezelfde kaarten voor alle zones en websites in het panel, met de
eigenaar (`mail.domainSuggestions`, optioneel per gebruiker). Een klik vult het domein in; daarna vraagt de wizard de
eerste mailbox of het postmasteradres. Een admin-domein is altijd meteen geverifieerd en hoort bij het panel (eigenaar
zetten via de domeinpagina); op eigen DNS zet het panel de records en kan de admin botsende records vervangen
(`mail.domains.replaceDnsConflicts`).

### Domeinbeheerders

Een **domeinbeheerder** is een gewone panelgebruiker die één of meer maildomeinen van een ander mag beheren, zonder admin
of eigenaar te worden (`mail.domain_admins`: domein, gebruiker, rechten, wie hem toevoegde). De eigenaar (tab
**Beheerders** van het domein, `myMail.domainAdmins.*`) en admins (`mail.domainAdmins.*`, ook voor domeinen zonder
eigenaar) nodigen uit op Discord-ID of gebruikersnaam, zoals bij subusers; een onbekend Discord-ID krijgt een leeg account.

| Recht | Wat |
|---|---|
| `mailboxes` | Mailboxen aanmaken, wijzigen (naam, quota, actief), wachtwoord zetten, verwijderen |
| `aliases` | Aliassen, catch-all en distributielijsten |
| `shared` | Gedeelde mailboxen aanmaken, wijzigen, verwijderen en hun leden |
| `security` | Beveiliging per mailbox: app-wachtwoorden, webmail-2FA resetten, alleen-webmail (limieten en de verzendblokkade blijven bij de admin) |
| `backups` | Backups bekijken, een mailbox of map herstellen |
| `imports` | Mail importeren |
| `dns` | DNS-records, DKIM, verificatie, DNS-controle, MTA-STS-modus |
| `reports` | DMARC- en TLS-rapporten |
| `quarantine` | Quarantaine, toegestane afzenders, message trace en statistieken |
| `admins` | Volledige beheerder: domeinbeheerders beheren en het activiteitenlog zien |

Standaard krijgt een nieuwe beheerder alles behalve `admins`. Een domein **verwijderen of overdragen** is nooit een recht:
dat blijft bij eigenaar en admin (FORBIDDEN `MAIL_OWNER_ONLY`). Het domein en zijn mailboxen, aliassen en lijsten zien mag
elke beheerder; zonder recht voor een actie volgt FORBIDDEN `MAIL_DOMAIN_PERMISSION`, en een domein dat hij niet beheert
geeft NOT_FOUND, net als een niet-bestaand id. Een beheerder kan zijn eigen rechten niet wijzigen (`MAIL_DOMAIN_ADMIN_SELF`),
maar wel het domein verlaten.

- **Limieten**: alles wat een beheerder aanmaakt telt voor de mailquota van de **eigenaar** (een domein zonder eigenaar:
  alleen de limieten van het domein), nooit voor die van de beheerder. Een beheerder heeft geen eigen mailhosting nodig;
  domeinen toevoegen kan hij alleen met een eigen quota.
- **Beheer vervalt met de eigenaar**: heeft de eigenaar geen mail meer (geen eigen instelling met *aan* en geen lopend
  abonnement met mail in het pakket, dus `myMail.quota` is null), dan zijn de beheerders van zijn domeinen
  **gepauzeerd**: ze hebben geen toegang meer, met dezelfde fouten als een vreemde (NOT_FOUND, of FORBIDDEN
  `MAIL_NOT_ENABLED` als ze verder niets meer beheren). Dat geldt in de centrale controle (`visibleDomains`,
  `mailDomainAccess`, `assertNeed`), in `myMail.access` (`managedDomains` telt alleen niet-gepauzeerde domeinen), in de
  lijsten en in de zoekfunctie. De rijen in `mail.domain_admins` blijven staan; krijgt de eigenaar zijn mail terug, dan
  werken ze meteen weer met dezelfde rechten. `MailDomain.adminsPaused` is true als het domein een eigenaar zonder
  mail heeft en er beheerders zijn; de admin ziet dan het label "beheerders gepauzeerd" op de kaart en in de kop, en een
  uitleg in de tab **Beheerders** (een eigenaar zonder mail ziet zijn domeinen zelf niet meer). De SQL-regel staat in
  `ownerHasMailSql` (`apps/web/server/mail/quota.ts`) en volgt `effectiveQuota`.
- **Domeinen van het panel** (zonder eigenaar): alleen admins wijzen er beheerders toe (`mail.domainAdmins.*`; een klant
  krijgt NOT_FOUND). Er gelden alleen de limieten van het domein zelf (`maxMailboxes`, `maxQuotaMb`), de beheerder heeft
  geen eigen mail nodig en zo'n domein pauzeert nooit. In de admin-UI staat bij het domein het label "domein van het
  panel", met uitleg in de tab **Beheerders**.
- **Navigatie**: `myMail.access` geeft `{ enabled, ownMail, ownedDomains, managedDomains }`; de pagina Mail is er als
  `enabled` (eigen quota of minstens één beheerd, niet-gepauzeerd domein). `myMail.domains.list` geeft eigen plus beheerde domeinen, met per
  domein `access` (`role` owner/manager/admin, `permissions`, `canDelete`); de UI verbergt daarmee knoppen en tabbladen.
- **Afdwingen**: alle `myMail.*`-procedures gaan via `apps/web/server/mail/access.ts` (`visibleDomains`,
  `mailDomainAccess(scope, domainId, recht)`, `assertNeed`), ook quarantaine, trace, DMARC, TLS-RPT, import, backups en
  beveiliging per mailbox.
- **Activiteitenlog**: elke mutatie in een domein krijgt `activity_log.mail_domain_id` en de rol in de metadata
  (`owner`, `manager` of `admin`); acties blijven `mail.<actie>` (klantkant) en `admin.mail.<actie>`. De eigenaar en
  volledige beheerders zien het log van het domein in de tab **Activiteit** (`myMail.domains.activity`), admins via
  `mail.domains.activity`. Beheer zelf: `mail.domain_admin.<invite|update|remove>`.
- **Meldingen**: de beheerder krijgt een melding (`mail_access`: in het panel en per e-mail, instelbaar) bij toevoegen,
  bij gewijzigde rechten en bij verwijderen door een ander, en ook als zijn toegang **gepauzeerd** of **hersteld** wordt
  omdat de eigenaar zijn mail verliest of terugkrijgt (eigen instelling door de admin, of een abonnement met mail dat
  opgezegd, opgeschort of weer actief wordt). Het panel houdt per eigenaar met beheerders bij of hij mail had
  (`mail.owner_access`) en vergelijkt dat elke scheduler-tik (en meteen na een wijziging van de mailquota door een
  admin); de eerste keer is alleen het uitgangspunt. Eén melding per overgang en per domein, alleen naar de beheerders
  van dat domein.

## DMARC-rapporten

Ontvangende mailservers (Gmail, Outlook, …) sturen dagelijks een **aggregaterapport** (RFC 7489, `rua`) naar het adres
in het DMARC-record: welke IP's mail verstuurden namens het domein, hoeveel, en of SPF en DKIM slaagden en "aligned"
waren. Het panel raadt per domein `rua=mailto:dmarc-reports@$MAIL_HOSTNAME` aan, verwerkt de rapporten en toont ze als
grafieken met advies: in **Admin > Mail > DMARC-rapporten** (alle domeinen of één, met "Nu ophalen") en op het tabblad
**DMARC** van elk maildomein (ook voor klanten, alleen hun eigen domeinen).

### Hoe de rapporten bij het panel komen

```
ontvanger ──25──▶ panel-postfix ── transport_maps: dmarc-reports@$MAIL_HOSTNAME → pipe "dmarc" (user dmarc)
                                     └─▶ dmarc-store: één bestand per bericht in
                                         /var/spool/postfix/dmarc-reports/new   (volume panel-postfix-spool)
panel (elke 5 min) ──▶ daemon GET /api/mail/dmarc/reports ── docker exec ls/cat + parsen (Go)
                   ──▶ opslaan in mail.dmarc_reports / mail.dmarc_records ──▶ POST …/ack (daemon verwijdert de bestanden)
```

Gekozen omdat er zo **geen nieuwe poort, geen extra wachtwoord en geen mailbox** bij komt: Postfix accepteert op
`MAIL_HOSTNAME` alleen dat ene adres (`relay_domains` + `relay_recipient_maps`, elk ander adres krijgt 550), de pipe
draait als de onbevoegde gebruiker `dmarc`, en de daemon gebruikt dezelfde `docker exec`-koppeling als de rest van
de mailmodule. Het panel bevestigt pas **na** het opslaan; valt het tussendoor weg, dan komt hetzelfde bericht
opnieuw en vangt de unieke index op (rapporteur, report-id) het dubbele op. Blijven de rapporten liggen (panel uit),
dan stelt Postfix boven 5000 wachtende berichten de aflevering uit (de ontvangers proberen het later opnieuw).

### Veilig verwerken

De daemon parst (`daemon/internal/mail/dmarc.go`), alleen met de standaardbibliotheek:

| Grens | Waarde |
|---|---|
| Bericht | max. 6 MiB (dmarc-store gooit grotere weg, zonder bounce), de parser weigert boven 8 MiB |
| Bijlage (gedecodeerd) | max. 8 MiB; MIME max. 64 delen en 5 niveaus diep |
| Formaten | `.xml`, `.xml.gz` (gzip), `.zip`, herkend aan de eerste bytes |
| Uitgepakt | max. 20 MiB per bericht, zelf geteld (een zip-header die liegt helpt niet) |
| Zip | max. 16 entries; alleen `*.xml` wordt gelezen |
| XML | strikt; elke `DOCTYPE`/`ENTITY`-declaratie wordt geweigerd (geen externe entities, geen "billion laughs"); max. 20 000 records, max. 8 rapporten per bericht |
| Inhoud | IP's moeten geldig zijn, tellers 0–10⁸, periode max. 62 dagen, vrije tekst wordt ingekort en ontdaan van stuurtekens |

Het panel bewaart alleen rapporten voor **geverifieerde maildomeinen** uit de eigen database (andere worden
weggegooid en geteld als "onbekend"), dedupliceert op rapporteur (`org_name`) + `report_id`, en verwijdert ze
**180 dagen** na het einde van de rapportperiode (elk uur gecontroleerd). Een domein verwijderen verwijdert ook zijn
rapporten. Let op: DMARC-rapporten zijn niet ondertekend; iedereen kan er een sturen. Het panel toont ze daarom alleen
als informatie en doet er zelf niets automatisch mee.

### Autorisatie van het rapportadres (RFC 7489 §7.1)

Staat het rapportadres in een ander domein dan het beleidsdomein (bv. `klant.nl` met rapporten naar
`dmarc-reports@mail.voorbeeld.nl`), dan sturen ontvangers alleen rapporten als de zone van `MAIL_HOSTNAME` dat
toestaat:

| Record | Naam | Waarde |
|---|---|---|
| TXT | `klant.nl._report._dmarc.mail.voorbeeld.nl` | `v=DMARC1` |

Admin > Mail > DMARC-rapporten toont per geverifieerd domein of dit record nodig is en of het gezet is (live
gecontroleerd). Niet nodig voor het domein van `MAIL_HOSTNAME` zelf (`voorbeeld.nl` bij `mail.voorbeeld.nl`). Een
wildcard (`*._report._dmarc.mail.voorbeeld.nl`) werkt ook, maar staat rapporten voor élk domein toe; het panel bewaart
toch alleen die van eigen domeinen.

### Advies

| Advies | Wanneer |
|---|---|
| Rapporten komen niet bij het panel | Het laatst gecontroleerde `_dmarc`-record bevat het rapportadres niet. |
| Nog geen rapporten | Geen rapporten in de gekozen periode. |
| Mail die niet door DMARC komt | Bronnen die op DKIM én SPF falen: eigen dienst → SPF aanvullen (`include:`/`ip4:`) of DKIM laten ondertekenen; onbekend → waarschijnlijk vervalsing. |
| Doorgestuurde mail | DKIM slaagt, SPF niet (doorsturen, mailinglijsten); geen actie nodig. |
| Klaar voor `p=quarantine` | `p=none`, ≥ 98% slaagt, ≥ 14 dagen gegevens en ≥ 100 berichten. |
| Klaar voor `p=reject` | `p=quarantine`, ≥ 99% slaagt, ≥ 30 dagen gegevens en ≥ 100 berichten. |
| Beleid geldt voor een deel | `pct` < 100. |

"Geslaagd" is wat de ontvanger rapporteert (`policy_evaluated`): DKIM- of SPF-alignment geslaagd. De dagen in de
grafiek zijn UTC-dagen (zo rapporteren de ontvangers).

### Met de hand

```
docker exec panel-postfix ls /var/spool/postfix/dmarc-reports/new     # wachtende rapporten
docker exec panel-postfix postconf relay_domains transport_maps         # dmarc-reports@$MAIL_HOSTNAME → dmarc:
docker logs panel-postfix 2>&1 | grep 'relay=dmarc'                     # afleveringen aan de pipe
```

## Quarantaine en message trace

**Wat er in quarantaine gaat.** Binnenkomende mail (niet ingelogd, niet via de interne poort 10025) die Rspamd zou
weigeren (actie `reject`, standaard vanaf score 15) of waarin ClamAV een virus vindt (`CLAM_VIRUS`), wordt niet
geweigerd maar vastgehouden: de postfilter `PANEL_QUARANTINE` in `rspamd/rspamd.local.lua` geeft de milter-actie
`quarantine` (eigen actie in `rspamd/local.d/actions.conf`: `no_threshold`, `milter = "quarantine"`), en Postfix zet het
bericht in zijn **hold-queue** (`milter-hold` in de log). Rspamd zet er de kopregel
`X-Panel-Quarantine: reason=<spam|virus>; score=…; symbols=…; virus=…` bij (een binnenkomende kopregel met die naam wordt
altijd verwijderd). Mail van ingelogde gebruikers wordt bij `reject` nog steeds geweigerd. De quarantaine is dus gewoon de
hold-queue: geen eigen opslag, en `postqueue -p` toont de berichten met een `!`.

**Vrijgeven en verwijderen.** De daemon doet uitsluitend (in `panel-postfix`):

```
postqueue -j                          # welke berichten op hold staan
postcat -e -h -q <id> …               # kopregels voor de lijst (gecachet per queue-id)
postcat -b -h -q <id>                 # voorvertoning; de daemon maakt er tekst van (nooit HTML, nooit bijlagen)
postsuper -H <id> && postqueue -i <id>   # vrijgeven: afleveren zonder nieuwe scan
postsuper -d <id> hold                # verwijderen, alleen uit de hold-queue
postsuper -d - hold                   # opruimen (ids op stdin)
```

Elke handeling controleert eerst met `postqueue -j` dat het bericht echt op hold staat; een bericht in een andere wachtrij
raakt de quarantaine nooit aan.

**Toegestane afzenders.** Per maildomein een lijst adressen (`naam@voorbeeld.nl`) of hele domeinen (`@voorbeeld.nl`).
Het panel geeft ze aan de daemon, die ze als Rspamd-map schrijft: `/var/lib/rspamd/dkim/quarantine-allow.map` (volume
`panel-mail-dkim`, regels `<ontvangend domein>:<afzender>`). Rspamd leest de map zelf opnieuw in. Spam van een toegestane
afzender (envelope of From) wordt afgeleverd met spamkenmerk; virussen gaan altijd in quarantaine. Let op: afzenders zijn
te vervalsen, sta dus geen grote freemail-domeinen toe.

**Message trace.** Postfix logt naar stdout (`maillog_file = /dev/stdout`) met lange queue-id's
(`enable_long_queue_ids = yes`, uniek in de tijd); Rspamd schrijft per gescand bericht één regel
`PANEL_TRACE {"qid":…,"action":…,"score":…,"symbols":[…],"subject":…,"from":…,"rcpts":[…],"msgid":…,"auth":…}`. De daemon
leest beide via de Docker-logs (`GET /api/mail/events?since=<cursor>`) en geeft gestructureerde gebeurtenissen terug
(ontvangen, gescand, in de wachtrij, afgeleverd, uitgesteld, teruggestuurd, geweigerd, op hold, vrijgegeven, verwijderd).
Het panel haalt ze elke minuut op en bewaart per bericht de route in `mail.trace_messages` / `mail.trace_events`, en tellers
per uur en domein in `mail.trace_stats` (400 dagen). De Docker-logs zelf roteren (3 × 10 MB per container); wat het panel
nog niet had opgehaald toen de log roteerde, ontbreekt in de trace.

**Bewaartermijn.** Admin > Mail > Quarantaine: bewaartermijn (standaard 14 dagen, voor quarantaine én trace) en maximale
omvang van de quarantaine (standaard 1024 MB). Elk uur ruimt het panel op: de daemon verwijdert berichten op hold die ouder
zijn dan de termijn, en daarna de oudste tot de totale omvang eronder zit; het panel verwijdert trace-gegevens en afgehandelde
quarantaine-rijen ouder dan de termijn.

**Wie ziet wat.** De admin ziet alles. Een klant (pagina Mail) ziet alleen binnenkomende berichten met een ontvanger in een
eigen domein (en daarvan alleen de eigen ontvangers) en uitgaande berichten van een eigen afzender; een ander id geeft
NOT_FOUND. Een bericht in quarantaine dat ook voor andere domeinen was, kan een klant wel bekijken maar niet vrijgeven of
verwijderen (`MAIL_QUARANTINE_SHARED`). Vrijgeven, verwijderen en de lijst toegestane afzenders staan in het
activiteitenlog (`admin.mail.quarantine.*`, `mail.quarantine.*`, `…allowlist.*`).

**Grafieken.** Afgeleverd, spam (afgeleverd met kenmerk), quarantaine, geweigerd en teruggestuurd per uur (24 uur), per 6 uur
(7 dagen) of per dag in Europe/Amsterdam (30 dagen): op het mailoverzicht, de trace-pagina en per domein (tab Verkeer). Een
bericht telt één keer, in de categorie waarin het eerst eindigde.

Met de hand:

```
docker exec panel-postfix postqueue -p | grep '!'          # berichten in quarantaine
docker exec panel-postfix postcat -h -q <id> | grep X-Panel-Quarantine
docker exec panel-postfix postsuper -H <id>                # vrijgeven
docker logs panel-rspamd 2>&1 | grep PANEL_TRACE | tail
```

## MTA-STS en TLS-rapporten

**MTA-STS** (RFC 8461) vertelt andere mailservers dat ze alleen via TLS met een geldig certificaat voor
`MAIL_HOSTNAME` aan een domein mogen afleveren (bescherming tegen een aanvaller die STARTTLS wegfiltert of een eigen
MX inschuift). Per maildomein kies je in het panel (tab DNS, kaart MTA-STS; admin en klant) de modus:

| Modus | Wat |
|---|---|
| Uit (`none`) | Geen policy; het panel toont geen `_mta-sts`-record. |
| Testen (`testing`, standaard) | Policy met `mode: testing`, `max_age: 86400`: servers melden problemen (TLS-rapporten) maar leveren toch af. |
| Afdwingen (`enforce`) | Policy met `mode: enforce`, `max_age: 604800`: servers leveren niet af zonder geldige TLS. |

Begin met testen en ga pas naar afdwingen als de TLS-rapporten een paar weken geen fouten tonen.

Zo werkt het:

- **Policy.** `https://mta-sts.<domein>/.well-known/mta-sts.txt` geeft `version: STSv1`, de modus, `mx: <MAIL_HOSTNAME>`
  en `max_age`. Het panel serveert hem (`apps/web/server/mail/mta-sts.ts`) alleen voor actieve, geverifieerde
  domeinen met een modus; voor elk ander domein en elk ander pad op `mta-sts.<domein>` is het antwoord 404.
- **Certificaat en route.** Net als bij autoconfig zet de daemon een dynamische Caddy-route `mta-sts.<domein>` naar het
  panel (`PUT /api/mail/autoconfig`, veld `mta_sts`), maar alleen als bij de laatste DNS-controle `mta-sts.<domein>`
  hierheen wees (CNAME naar `MAIL_HOSTNAME` of een A-record naar ons IP). Caddy haalt dan het certificaat; zonder dat
  record zou Caddy vergeefs certificaten aanvragen. Alleen met `HTTP_MODE=direct`.
- **Het id.** `_mta-sts.<domein>` = `v=STSv1; id=<id>`, met als id de eerste 20 hextekens van de SHA-256 van de
  policy-tekst. Het verandert dus vanzelf bij elke wijziging (modus, `MAIL_HOSTNAME`); het panel toont dan het
  record met de oude waarde als "andere waarde". Werk het record bij, anders blijven servers de oude policy gebruiken
  tot die verloopt.
- **DNS-check.** `_mta-sts` (TXT met het juiste id), `mta-sts.` (CNAME/A) en `_smtp._tls` (TXT met ons rapportadres in
  `rua`) worden bij elke DNS-controle meegecontroleerd en staan apart in het scherm (sectie "MTA-STS en
  TLS-rapporten"). Ze zijn aanbevolen, niet verplicht: ze tellen niet mee voor de DNS-status. Met een Cloudflare-koppeling
  zet "Automatisch instellen" ook de TXT-records `_mta-sts` en `_smtp._tls`.

**TLS-rapporten** (SMTP TLS Reporting, RFC 8460) komen binnen op `tls-reports@$MAIL_HOSTNAME` (het `rua` in
`_smtp._tls`) en gaan precies zoals de [DMARC-rapporten](#dmarc-rapporten):

```
ontvanger ──25──▶ panel-postfix ── transport_maps: tls-reports@$MAIL_HOSTNAME → pipe "tlsrpt" (user dmarc)
                                     └─▶ dmarc-store tlsrpt: /var/spool/postfix/tls-reports/new
panel (elke 5 min) ──▶ daemon GET /api/mail/tlsrpt/reports ── parsen (Go) ──▶ mail.tls_reports ──▶ POST …/ack
```

De daemon (`daemon/internal/mail/tlsrpt.go`) leest bijlagen `application/tlsrpt+gzip` of `+json` (ook `.json`/`.json.gz`)
met dezelfde MIME-limieten als DMARC, pakt gzip uit tot hoogstens 4 MiB (zelf geteld), accepteert hoogstens 100 policies
en 1000 foutregels per rapport en controleert datums, tellers, domeinen en IP's. Het panel bewaart alleen rapporten voor
geverifieerde eigen domeinen, dedupliceert op rapporteur + report-id en verwijdert ze na 180 dagen. Op het tabblad
**TLS-rapporten** van een maildomein (admin en klant) staan geslaagde/mislukte sessies per dag, de foutsoorten
(bv. `certificate-expired`, `sts-policy-fetch-error`) met MX en verzendende IP's, en de rapporteurs; de admin kan
ze direct ophalen (`mail.tlsrpt.fetchNow`). Net als DMARC-rapporten zijn TLS-rapporten niet ondertekend: alleen
informatie.

Voor domeinen buiten het domein van `MAIL_HOSTNAME` is (anders dan bij DMARC) geen autorisatierecord nodig.

## Gedeelde mailboxen en distributielijsten

**Distributielijsten** (tab **Lijsten** van een maildomein, admin en klant): één adres (bv. `team@voorbeeld.nl`) dat
naar alle leden gaat, ook externe adressen. Een lijst telt als één alias voor de [pakketlimieten](#mailhosting-voor-klanten);
leden in een eigen domein moeten bestaan. Postfix kent de lijst via `mail.v_aliases` (lijsten staan daar naast de
aliassen, met de leden komma-gescheiden), dus er is geen aparte lijstsoftware.

Met **"Alleen leden mogen posten"** weigert de mailserver mail van anderen aan die lijst met
`550 5.7.1 Only members may post to …`: de daemon schrijft `lists.map` (een Rspamd-map in `panel-mail-dkim`, regels
`<lijst>` en `<lijst>:<lid>`, `PUT /api/mail/lists`) en de prefilter `PANEL_LIST_MEMBERS_ONLY`
(`deploy/mail/rspamd/panel-lists.lua`) controleert de envelope-afzender en het From-adres. Zo'n weigering gaat niet in
de quarantaine. Let op: afzenders zijn te vervalsen; dit is een drempel tegen ongewenste mail, geen beveiliging. Bij een
bericht aan meerdere ontvangers geldt de weigering voor het hele bericht. Het panel stuurt de map na elke wijziging en
elk uur opnieuw.

**Gedeelde mailboxen** (tab Mailboxen, knop "Gedeelde mailbox"): een mailbox zonder eigen login (willekeurig wachtwoord
dat nergens staat; wachtwoord instellen kan niet) met een quota zoals elke mailbox (telt mee voor de limieten). Leden zijn
mailboxen in domeinen van dezelfde eigenaar, met:

| Recht | Dovecot-ACL |
|---|---|
| Lezen | `lookup read write-seen` (eigen gelezen-vlaggen: `INDEXPVT`) |
| Lezen en schrijven | ook `write write-deleted insert post expunge create delete` |
| Versturen als het adres (optie) | lid staat in `mail.v_senders` voor dat adres (Postfix `smtpd_sender_login_maps`) |

Leden zien de mailbox in hun eigen IMAP-account en in de webmail als `Shared/<adres>` (Dovecot: plugin `acl`,
`acl_shared_dict = file:/var/vmail/shared-mailboxes.db`, namespace `shared` met prefix `Shared/%u/`). De daemon zet de
ACL op elke map van de gedeelde mailbox (`PUT /api/mail/mailboxes/{adres}/acl`: `doveadm acl set/delete` en
`doveadm acl recalc`); nieuwe submappen erven de ACL. Een master-login (webmail) krijgt de ACL's van de mailbox zelf
(`acl_user = %u`). Let op: `doveadm` zelf negeert ACL's; controleer rechten dus via IMAP.

```
docker exec panel-dovecot doveadm acl get -u info@voorbeeld.nl INBOX        # wie heeft welke rechten
docker exec panel-dovecot cat /var/vmail/shared-mailboxes.db                 # wie deelt met wie
```

## Mail importeren

Per mailbox (tab **Importeren**, of "Mail importeren" in het menu van een mailbox; admin en klant): IMAP-server van de
oude provider, poort, SSL/TLS (993) of STARTTLS (143), gebruikersnaam en wachtwoord. Het panel bewaart het wachtwoord
versleuteld (`mail.imports.password_enc`) zolang de taak loopt en **wist het zodra hij klaar is** (geslaagd, mislukt of
geannuleerd). Opnieuw uitvoeren vraagt het wachtwoord dus opnieuw en is veilig: imapsync slaat berichten over die er al
zijn (vergelijkt Message-ID en kopregels), er komt niets dubbel.

Zo werkt het (`daemon/internal/mail/import.go`):

1. Het panel maakt een willekeurig token (alleen de SHA-256 staat in `mail.imports`) en start de taak bij de daemon
   (`PUT /api/mail/imports/{id}`). Dovecot heeft een derde passdb (`dovecot-import.conf.ext`, view
   `mail.v_import_logins`): zolang de import loopt (en hoogstens 25 uur) kan de importcontainer met dat token als de
   mailbox inloggen. Geen master-wachtwoord in de container.
2. De daemon zoekt de host op (alleen publieke IPv4-adressen; privé, loopback, link-local en de eigen hostnamen worden
   geweigerd) en maakt een netwerk `panel-mailimport-<id>-<hex>` met een /28 uit `DOCKER_NETWORK_POOL`. Met het
   egress-filter aan mag dat netwerk uitsluitend naar die host:poort en naar adressen binnen de pool (Dovecot); geen DNS,
   geen internet, geen poorten van de host (`egress.Firewall.RestrictTemp`). Staat het filter uit (bv. op `.test`), dan
   staat dat in de log van de import.
3. `panel-dovecot` wordt tijdelijk aan dat netwerk gekoppeld (alleen `network connect/disconnect`, zoals de MariaDB bij
   sites) en een container `panel-mailimport-<id>-<hex>` (image `MAIL_IMPORT_IMAGE`, labels `panel.managed`,
   `panel.instance`, `panel.role=mail-import`, `panel.import_id`) draait imapsync: read-only, `cap_drop: ALL`, 512 MB,
   als `nobody`, wachtwoorden in bestanden (0400) op een read-only mount, nooit in argv of env, de bron via
   `--add-host`. Mappen worden automatisch gekoppeld (`--automap`), datums blijven (`--syncinternaldates`).
4. De voortgang (berichten, bytes, mappen) en de laatste 64 KB log (wachtwoorden vervangen door `***`) vraagt het panel
   op bij het openen van de pagina en elke scheduler-tik (`GET /api/mail/imports/{id}`). Annuleren stopt de container.
   Na afloop verdwijnen container, netwerk, koppeling en wachtwoordbestanden; achtergebleven importcontainers en
   -netwerken ruimt de daemon bij zijn start op. Was de daemon tussendoor herstart, dan zet het panel de import op mislukt
   (opnieuw uitvoeren kan).

Let op: de importcontainer kan op het eigen netwerk alle poorten van `panel-dovecot` bereiken (ook LMTP en de
SASL-poort voor Postfix); het netwerk bestaat alleen zolang de import loopt.

## Mailboxen in de backups

Mailboxen gaan naar dezelfde **backuplocaties** als serverbackups (Admin > Backuplocaties: S3, SFTP, FTP(S), SMB;
standaard de locatie van de lokale node, anders de enige). Admin > Mail > **Backupschema's**: per maildomein of per klant
(alle domeinen van die klant), met een cron-schema in Europe/Amsterdam (zoals serverschema's) en "bewaren" (aantal
runs). Op het tabblad **Backups** van een maildomein maakt de admin ook direct een backup ("Nu back-uppen") en zetten
admin en klant een **hele mailbox of één map** terug (de klant alleen mailboxen in zijn eigen domeinen).

Garanties (zoals serverbackups, en hun code: `daemon/internal/backup` `PutObject`/`OpenObject`):

- **Eén object per mailbox**: `mail/<domein>/<run>/<lokaal>_at_<domein>.tar.zst` (of `mail/owner-<id>/…` bij een
  klantschema): `tar` van `<MAIL_VMAIL_DIR>/<domein>/<local>` in `panel-dovecot` → zstd → SHA-256 tijdens het streamen.
  Een mailbox die mislukt laat de rest doorgaan (run "deels gelukt").
- **Atomisch op de locatie**: S3 met multipart (een object bestaat pas na de laatste stap), SFTP/FTP/SMB via
  `<key>.part` en hernoemen; na een fout wordt het halve object verwijderd.
- **Herstel controleert eerst**: het object gaat naar een tijdelijk bestand op de node; klopt de SHA-256 of de lengte
  niet, dan stopt het herstel en blijft de mailbox ongewijzigd. Pas daarna wordt het archief in Go opnieuw geschreven
  (alleen mappen en gewone bestanden, geen absolute paden of `..`, eigenaar vmail) en in
  `<MAIL_VMAIL_DIR>/.panel-restore/<id>` uitgepakt.
- **Omwisselen**: `doveadm kick`, de huidige mailbox (of map: `Maildir/.<map>` in Maildir++/mUTF-7; bij INBOX `cur`/`new`
  en de uidlist) gaat opzij, de herstelde komt op zijn plek (`mv -T`), daarna `doveadm force-resync` en
  `doveadm quota recalc`. De inhoud van die mailbox/map wordt dus vervangen; mail die na de backup in die map kwam is weg.
- **Bewaren**: per schema de laatste `keep` voltooide runs; oudere gaan van de locatie en uit de database.

Mailboxen die Dovecot op dat moment wijzigt worden zoals ze zijn meegenomen (Maildir-bestanden veranderen niet; `tar`
meldt hooguit verdwenen bestanden). Het panel vraagt de status op bij de daemon (`GET /api/mail/backups/{id}`,
`/api/mail/restores/{id}`); de daemon bewaart die alleen in het geheugen: na een herstart van de daemon gaat een lopende
run op mislukt.

## Agenda en contacten

Optioneel: Radicale (CalDAV/CardDAV) als container `panel-radicale` in het compose-profiel `mail-dav`. Aanzetten in
Admin > Mail (kaart "Agenda en contacten"; de daemon draait `deploy/mail.sh dav-enable`, dat `mail-dav` aan
`COMPOSE_PROFILES` toevoegt en alleen Radicale bouwt en start) of met de hand:

```
sudo deploy/mail.sh dav-enable     # of dav-disable (de agenda's blijven in de volume panel-mail-dav)
```

- **Adres**: `https://$MAIL_HOSTNAME/dav/`. Apps vinden het zelf via `https://$MAIL_HOSTNAME/.well-known/caldav` en
  `/.well-known/carddav` (doorverwijzing naar `/dav/`) en via de SRV-records `_caldavs._tcp`/`_carddavs._tcp`
  (zie [DNS](#dns)). Gebruikersnaam = het mailadres, wachtwoord = het mailboxwachtwoord.
- **Inloggen**: Caddy (`deploy/caddy/mail/on-site.caddy`) stuurt elk verzoek eerst naar het panel
  (`forward_auth`, `GET /api/dav/auth` met `X-Panel-Site: dav`); dat controleert adres en wachtwoord zoals de webmail
  (Argon2id, actieve mailbox in een actief, geverifieerd domein; gedeelde mailboxen niet), begrenst mislukte pogingen per
  IP (20) en per adres (10) per 15 minuten en antwoordt met `X-Remote-User: <adres>`. Radicale vertrouwt alleen die
  header (`auth type = http_x_remote_user`, `rights = owner_only`: ieder ziet alleen zijn eigen agenda's en
  adresboeken). Caddy verwijdert een meegestuurde `X-Remote-User` en het `Authorization`-header naar Radicale. Een
  geslaagde controle wordt 5 minuten in het geheugen van het panel onthouden (anders kost elk DAV-verzoek een
  Argon2-berekening); een nieuw wachtwoord geldt daardoor binnen 5 minuten. Zonder `X-Panel-Site: dav` antwoordt
  `/api/dav/auth` 404 (de panel- en nodesites verwijderen die header altijd).
- **App-wachtwoorden en blokkades**: zoals Dovecot accepteert `/api/dav/auth` het hoofdwachtwoord (niet bij
  "hoofdwachtwoord alleen voor de webmail") of een [app-wachtwoord](#beveiliging-tegen-misbruik); een geblokkeerd IP komt
  er niet in en mislukte pogingen tellen mee voor de brute-force-blokkade (dienst `webmail`). De controle zit op één
  plek: `verifyDavLogin` in `apps/web/server/mail/dav.ts`.
- **Netwerk**: Radicale hangt alleen aan `panel-frontend` (Caddy en het panel), zonder gepubliceerde poort.
- **Webmail**: Instellingen > **Agenda & contacten** toont de verbindingsgegevens (serveradres, gebruikersnaam), de
  afspraken van de komende 30 dagen en de contacten (zoeken), alleen-lezen. Gekozen omdat bewerken in een agenda-app
  (telefoon, Thunderbird) hoort: één bron, en de webmail hoeft geen iCalendar/vCard te schrijven. Het panel leest
  Radicale rechtstreeks (`MAIL_DAV_URL`, met het adres uit de webmailsessie als `X-Remote-User`); herhalende afspraken
  verschijnen met hun eerste keer.
## Beveiliging tegen misbruik

Alles staat in **Admin > Mail > Beveiliging** (en per mailbox onder **Beveiliging** in het menu van de mailbox). Het
panel bewaart de instellingen (`settings` `mail.security` en `mail.relay`) en geeft ze aan de daemon, bij elke wijziging
en elk uur opnieuw (zo krijgt ook een nieuwe container alles terug). Meldingen gaan naar de admins via het gewone
meldingssysteem (panel, Discord, e-mail), gebeurtenis **Mailbeveiliging** (`mail_security`, één bericht per mailbox of
IP per uur, herhalingen als samenvatting).

### Uitgaande limieten per mailbox

| | |
|---|---|
| Wat telt | Ontvangers per ingelogde gebruiker (SASL, ook de webmail) per **klokuur** en per **dag (UTC)**, vaste vensters. Een bericht aan 5 ontvangers telt als 5. |
| Standaard | 100 per uur, 500 per dag. 0 = geen limiet. |
| Waar ingesteld | Standaard (Admin > Mail > Beveiliging), per pakket (Admin > Pakketten, *Verzendlimiet per uur/dag*: leeg = standaard, 0 = geen limiet; geldt voor de mailboxen van klanten met een lopend abonnement, bij meerdere pakketten het ruimste), per klant (Admin > Gebruikers > gebruiker > Mail: geldt voor alle mailboxen in zijn domeinen) en per mailbox (alleen een admin). Volgorde: **mailbox > klant > pakket > standaard**; bij de mailbox staat waar de limiet vandaan komt. Een pakketwijziging gaat meteen naar Rspamd. Een klant ziet zijn limieten maar kan ze niet wijzigen. |
| Weigering | Rspamd geeft het bericht een *soft reject*: de client krijgt een **tijdelijke fout (4xx)** met `451 4.7.1 Outgoing limit of N recipients per hour reached for <adres>; try again later`. Het bericht telt dan niet mee; geweigerde ontvangers worden apart geteld. |
| Melding | Elke weigering staat in **Recente overschrijdingen** (30 dagen bewaard) en geeft een melding aan de admins. |
| Automatisch blokkeren | Halen verstuurd + geweigerd in één venster **3× de limiet** (instelbaar, 0 = uit), dan blokkeert het panel de mailbox voor verzenden: Postfix weigert submission met `550 5.7.1 Sending from this mailbox is blocked`. Deblokkeren in Admin > Mail > Beveiliging of bij de mailbox (alleen admins). Een admin kan ook met de hand blokkeren. |

Gekozen voor de **Rspamd-module** (eigen Lua-prefilter `PANEL_RATELIMIT` in `rspamd/rspamd.local.lua`, tellers in
`panel-mail-redis`) in plaats van een Postfix-policyservice: Rspamd zit al in de route van elk ingelogd bericht (milter),
heeft al een eigen Redis en een map-mechanisme dat zonder herstart herlaadt (zoals de toegestane afzenders), en er komt
geen extra proces of poort bij. De limieten staan in `/var/lib/rspamd/dkim/ratelimit.map` (volume `panel-mail-dkim`,
regels `__default__ <uur>:<dag>` en `<adres> <uur>:<dag>`, `PUT /api/mail/ratelimits`). Elke weigering geeft een logregel
`PANEL_RATELIMIT {json}`; de daemon geeft die als gebeurtenis `ratelimit` door (`GET /api/mail/events`) en het panel verwerkt
hem met de message trace (elke minuut). De verzendblokkade staat in de database (`mail.mailboxes.send_blocked_at`, view
`mail.v_send_blocked`) en geldt dus meteen en ook als Rspamd niet draait.

Let op: draait Rspamd of zijn Redis niet, dan wordt er niet geteld (`milter_default_action = accept`); de verzendblokkade
werkt wel.

### postscreen (poort 25)

Poort 25 loopt eerst door **postscreen** (`master.cf`), daarna pas smtpd. Alleen poort 25: 465/587 zijn voor ingelogde
gebruikers. Alleen tests die gewone mailservers nooit vertragen of weigeren:

- **pregreet**: een client die al praat vóór de begroeting is een bot (`postscreen_greet_action = enforce`). Een nieuwe
  client wacht daardoor één keer een paar seconden op de begroeting; daarna onthoudt postscreen hem (`PASS NEW`/`PASS OLD`).
- **DNSBL-weging** (`postscreen_dnsbl_threshold = 3`): `zen.spamhaus.org` 3, `b.barracudacentral.org` 2, `bl.spamcop.net` 2,
  `psbl.surriel.com` 1, `bl.mailspike.net` 1; positief `list.dnswl.org` −2, `wl.mailspike.net` −1. Eén grote lijst is
  genoeg, de kleine alleen samen.
- Geen *deep protocol tests* (pipelining, bare newline, non-SMTP): die laten een legitieme server opnieuw verbinden.

Allowlist: loopback, de **gateway van het Docker-netwerk** (IPv6- en docker-proxy-verbindingen komen daarvandaan; zonder
uitzondering zou één bot al die afzenders laten blokkeren; de entrypoint schrijft `/etc/postfix/postscreen_gateway.cidr`) en
de lijsten **Altijd toelaten** / **Altijd weigeren** in het panel (`/var/spool/postfix/panel/postscreen_access.cidr`,
`PUT /api/mail/postscreen`, daarna `postfix reload`). Weigeren gaat voor toelaten.

Postscreen vraagt de lijsten op via **`panel-unbound`**, de recursieve resolver van de mailmodule (met DNSSEC), net als
Rspamd. Spamhaus antwoordt niet op publieke resolvers (Google, Cloudflare); via Unbound vraagt de machine zelf, dus de
lijsten werken ook als de host een publieke resolver gebruikt. Zo werkt het: de opzoekingen doet de dienst `dnsblog`
(`master.cf`), als enige chrooted in `/var/spool/postfix`, en die leest `/var/spool/postfix/etc/resolv.conf`. Die schrijft
`mail-dns` bij de start (en bij `mail-reload`) met het IP van de Unbound-container (`MAIL_DNS_HOST`, standaard `unbound`);
een waakproces volgt een nieuw IP na een herstart van Unbound. De rest van Postfix houdt de resolver van de container,
want die kent de namen van de andere containers (`rspamd`, `dovecot`, `postgres`). Gekozen boven een vast IP voor Unbound
in compose: dat vraagt een vast subnet voor `panel-mail`, wat bij een bestaande installatie niet zonder het netwerk opnieuw
te maken kan en met netwerken op de host kan botsen. Is Unbound er niet, dan valt `dnsblog` terug op de resolver van de
container: Spamhaus geeft dan `127.255.255.x`, dat telt in de weging niet mee, dus er wordt niets ten onrechte geweigerd.

### Brute force (IMAP, ManageSieve, SMTP-submission, webmail)

| | |
|---|---|
| Bron | De daemon leest de Docker-logs van `panel-dovecot` (`imap-login`/`managesieve-login`: `… (auth failed, N attempts …): user=<…>, rip=…`) en `panel-postfix` (`warning: …[IP]: SASL PLAIN authentication failed`) en geeft ze als gebeurtenis `auth_failed` door; de webmail telt zelf (ook een foute 2FA-code). |
| Drempel | Standaard **10 mislukte logins binnen 15 minuten** per IP. |
| Blokkade | Eerste keer 15 minuten, elke volgende binnen 30 dagen **4× zo lang** (15 min, 1 uur, 4 uur, 16 uur, …), maximaal 7 dagen (instelbaar). |
| Afdwingen | View `mail.v_ip_blocks`: Dovecot heeft een *deny*-passdb vooraan (`dovecot-sql-deny.conf.ext`; ook SMTP AUTH loopt via Dovecot), Postfix verbreekt op 465/587 meteen bij het verbinden (`check_client_access` met `smtpd_delay_reject = no`, `421 4.7.1`) en de webmail geeft `TOO_MANY_ATTEMPTS`. Werkt zonder herstart. |
| Nooit blokkeren | Loopback, privénetwerken (10/8, 172.16/12, 192.168/16, 100.64/10, link-local, fc00::/7; daaronder de Docker-gateway, waar ook de webmail van de daemon vandaan komt), `MAIL_PUBLIC_IPV4`/`MAIL_PUBLIC_IPV6` en de lijst **Nooit blokkeren**. |
| In het panel | Lopende blokkades (met diensten en geprobeerde namen), opheffen, met de hand blokkeren, en de mislukte logins van de laatste 24 uur per IP. Mislukte logins worden 2 dagen bewaard, blokkades 90 dagen na afloop. |

Vertraging: het panel verwerkt de logs elke minuut; binnen die minuut vertraagt Dovecot elke mislukte poging al
(`auth_failure_delay`, 2 s).

### App-wachtwoorden en webmail-2FA

- **App-wachtwoorden** per mailbox (max. 20): naam, aangemaakt, laatst gebruikt (tijd en IP), intrekken. Aanmaken in de
  webmail (Instellingen > Beveiliging, met het huidige wachtwoord) of in het panel bij de mailbox (eigenaar of admin). Vorm
  `xxxx-xxxx-xxxx-xxxx` (80 bits), alleen bij het aanmaken zichtbaar. Opgeslagen als Argon2id-hash, net als het
  hoofdwachtwoord, plus een zoeksleutel (eerste 16 hex-tekens van SHA-256) zodat Dovecot niet alle hashes hoeft te proberen.
  Dovecot vraagt ze op met de functie `mail.app_password_auth(adres, wachtwoord, ip)` (SECURITY DEFINER; `mail_reader`
  heeft alleen EXECUTE) als tweede passdb na het hoofdwachtwoord; die werkt ook "laatst gebruikt" bij (hoogstens één keer
  per minuut). Een app-wachtwoord werkt voor IMAP, ManageSieve en SMTP, niet voor de webmail.
- **Hoofdwachtwoord alleen voor de webmail** (`webmail_only`): mailprogramma's moeten dan een app-wachtwoord gebruiken. De
  webmail blijft werken (het panel controleert het wachtwoord zelf; de daemon logt in als master user, en de passdb-query
  laat het hoofdwachtwoord alleen toe als `%{master_user}` gezet is).
- **Webmail-2FA (TOTP)** per mailbox: aanzetten in de webmail (huidig wachtwoord, QR-code, code); daarna vraagt de login na
  een juist wachtwoord om de code. Uitzetten met wachtwoord + code, of door de eigenaar/admin in het panel (telefoon kwijt).
  Het geheim staat versleuteld in `mail.mailboxes.totp_secret_enc`.

### Relay-host (smarthost)

Voor machines waar poort 25 uitgaand dicht zit: **Admin > Mail > Beveiliging > Relay-host**. Host (hostnaam, geen IP: het
certificaat wordt erop gecontroleerd), poort, versleuteling **STARTTLS** (meestal 587) of **TLS vanaf het begin** (meestal
465), gebruiker en wachtwoord (versleuteld in `settings`, nooit terug naar de browser). **Verbinding testen** maakt vanaf de
machine een proefverbinding (TLS met certificaatcontrole, EHLO, AUTH; er wordt niets verstuurd).

Zo werkt het: de daemon schrijft in het spoolvolume van `panel-postfix` `relay_transport` (`panelrelay:[host]:poort` of
`panelrelays:[host]:poort`) en `relay_passwd` (root, 0600) en zet `default_transport` (`PUT /api/mail/relay`, daarna
`postfix reload`); de entrypoint past het bij elke start opnieuw toe. De transports `panelrelay`/`panelrelays` (`master.cf`)
hebben TLS verplicht met `smtp_tls_security_level = secure` (geldig certificaat voor de hostnaam), minimaal TLS 1.2, en
SASL zonder anonieme mechanismen. Alleen uitgaande mail gaat via de relay; aflevering in eigen mailboxen en de
DMARC-rapporten niet. DKIM-ondertekening gebeurt nog steeds hier, vóór de relay. Met een relay-host is de systeemcheck
**uitgaande poort 25** niet meer verplicht. Zet bij de relay-provider SPF (`include:` van de provider) goed, anders landt je
mail als spam.

## Back-up

Mailboxen zelf kun je met [backupschema's](#mailboxen-in-de-backups) naar een backuplocatie laten gaan (en per mailbox
of map terugzetten). Voor een volledige machine-backup zijn belangrijk de volumes `panel-vmail` (alle mail, ook de gedeelde-mailboxendict), `panel-postfix-spool` (wachtrij en nog niet opgehaalde DMARC- en TLS-rapporten), `panel-mail-dav` (agenda's en contacten), `panel-mail-dkim` (DKIM-sleutels en de lijsten-map; zonder de sleutels kloppen de
DNS-records niet meer) en de Postgres-database van het panel (domeinen, mailboxen, wachtwoorden).
`panel-rspamd-data`, `panel-mail-redis` en `panel-clamav-db` zijn te herbouwen. Berichten in quarantaine staan in
`panel-postfix-spool` (hold-queue), net als de postscreen-lijst en de relay-host met zijn wachtwoord
(`/var/spool/postfix/panel/`). Let op:
`deploy/uninstall.sh --purge` verwijdert ook de mailvolumes.

## Probleemoplossing

Logs: `docker logs panel-postfix` (en `panel-dovecot`, `panel-rspamd`, `panel-clamav`, `panel-unbound`).

| Probleem | Controleren |
|---|---|
| Container start niet: `MAIL_HOSTNAME is empty or invalid` | `MAIL_HOSTNAME` in panel.env (kleine letters), daarna `deploy/mail.sh enable`. |
| `password authentication failed for user "mail_reader"` | Het panel zet de rol bij zijn start: herstart het panel (`docker restart panel-web`) na een gewijzigd `MAIL_DB_PASSWORD`, daarna de mailcontainers. |
| Mailprogramma waarschuwt voor het certificaat | `docker logs panel-postfix` toont `using a self-signed one`: Caddy heeft nog geen certificaat. Kijk in `docker logs panel-caddy` (A-record, poort 80), daarna `deploy/mail.sh reload`. |
| Inkomende mail komt niet aan | MX-record; poort 25 van buitenaf open (`telnet mail.voorbeeld.nl 25` vanaf een andere machine); `docker logs panel-postfix`. |
| Uitgaande mail blijft in de wachtrij | `docker exec panel-postfix postqueue -p`; vaak blokkeert de provider uitgaand 25 of ontbreekt PTR/SPF. Opnieuw proberen: `docker exec panel-postfix postqueue -f`. |
| Mail van ons komt bij anderen in spam | PTR = `MAIL_HOSTNAME`, SPF, DKIM en DMARC in het panel groen; IP niet op een blacklist (systeemcheck). |
| Systeemcheck: PTR, FCrDNS of HELO rood terwijl de PTR bij je hoster al goed staat | Het panel beoordeelt deze drie checks met de publieke resolvers (1.1.1.1 en 8.8.8.8, rechtstreeks gevraagd: nooit de resolver van de host of `/etc/hosts`; `apps/web/server/mail/check-resolvers.ts`). Geven de resolvers verschillende antwoorden, dan staan ze allemaal bij de check, met de TTL: de resolver van de hoster (die de daemon op de host gebruikt) kan een oude PTR tot een dag cachen, en `/etc/hosts` met `127.0.1.1 <oude hostnaam>` telt niet mee. Verschillen 1.1.1.1 en 8.8.8.8 onderling, dan is een wijziging nog onderweg: wacht de TTL af. |
| Botsing in het tabblad DNS (MX of SPF naar een andere provider) | Zie [Records worden automatisch gezet](#records-worden-automatisch-gezet): **Vervangen** of **Mijn records houden**. |
| `Relay access denied` bij versturen | Het mailprogramma logt niet in of gebruikt poort 25: gebruik 465 of 587 met inloggen. |
| `Sender address rejected: not owned by user` | Je verstuurt als een adres dat niet van jouw mailbox is. Maak een alias naar je mailbox. |
| Outlook/Thunderbird vindt de instellingen niet | Is het domein geverifieerd en actief? Staan de aanbevolen records (CNAME `autoconfig.`/`autodiscover.`, SRV)? Test met `curl` (zie [Mailprogramma's automatisch instellen](#mailprogrammas-automatisch-instellen)); `curl -s --unix-socket /run/panel/daemon.sock -H "Authorization: Bearer $NODE_TOKEN" http://d/api/mail/autoconfig` toont de domeinen met routes. |
| Mailbox vol | Quota in het panel verhogen; `docker exec panel-dovecot doveadm quota get -u adres@domein`. |
| MTA-STS-policy niet bereikbaar | Klopt `mta-sts.<domein>` (CNAME/A) bij de laatste DNS-controle? Dan zet de daemon de route; `curl -s https://mta-sts.<domein>/.well-known/mta-sts.txt`. Na een wijziging van de modus het `_mta-sts`-record bijwerken (nieuw id). |
| Mail importeren mislukt meteen | De log in het panel: `EXIT_AUTHENTICATION_FAILURE_USER1` = verkeerde gegevens bij de oude provider; "private or local address" = de bron is geen publiek IPv4-adres. `docker ps --filter label=panel.role=mail-import` toont lopende imports. |
| Agenda-app logt niet in | Staat de dienst aan (Admin > Mail) en draait `panel-radicale`? Na 10 mislukte pogingen per adres 15 minuten wachten. `docker logs panel-radicale`. |
| Rspamd zonder blacklists | `docker logs panel-rspamd` moet beginnen met `rspamd: DNS resolver unbound (…)`. Draait `panel-unbound`? |
| `451 4.7.1 Outgoing limit of … recipients per hour/day reached` | De uitgaande limiet van de mailbox (Admin > Mail > Beveiliging, of bij de mailbox). Gaat vanzelf weg in het volgende uur/de volgende dag. |
| `550 5.7.1 Sending from this mailbox is blocked` | De mailbox is voor verzenden geblokkeerd (automatisch na 3× de limiet, of met de hand). Controleer het wachtwoord (gelekt?) en deblokkeer bij de mailbox. |
| Mailprogramma kan niet meer inloggen, webmail wel | Staat "hoofdwachtwoord alleen voor de webmail" aan? Gebruik een app-wachtwoord. Of het IP is geblokkeerd (Admin > Mail > Beveiliging > Geblokkeerde IP-adressen). |
| Uitgaande mail blijft hangen met een relay-host | `docker exec panel-postfix postqueue -p`: `SASL authentication failed` (gegevens), `certificate verification failed` (hostnaam/certificaat van de relay), `Connection refused` (poort). Test in het panel met **Verbinding testen**. |
| Virusscanner traag bij de start | ClamAV laadt eerst zijn definities (enkele minuten, ~1,5 GB RAM). Tot dan levert Rspamd mail af met een melding in de log. |

Handige commando's:

```
docker exec panel-postfix postqueue -p                 # wachtrij
docker exec panel-postfix postsuper -d <queue-id>      # bericht uit de wachtrij halen
docker exec panel-dovecot doveadm who                  # wie is er ingelogd
docker exec panel-dovecot doveadm user '*'             # alle mailboxen zoals Dovecot ze ziet
docker exec panel-rspamd rspamc stat                   # statistieken van het spamfilter
```

## Testen

`deploy/test/mail-stack.sh` bouwt de images en start een minimale stack met een eigen Postgres (labels
`panel.test=true` + `panel.instance=mailstack-<pid>`, willekeurige poorten op 127.0.0.1, ClamAV uit). Het test
aflevering via SMTP, IMAPS met een Argon2id-wachtwoord, geen open relay, submission met inloggen (587 en 465), de
controle op het afzenderadres, catch-all, DKIM-ondertekening, quota uit SQL en `mail-reload`, en daarna de webmail:
master-login via IMAP en SMTP (goed/fout wachtwoord, ander netwerk, afzender van een ander), de speciale mappen,
`rspamc learn_spam/learn_ham` via `docker exec`, een Sieve-afwezigheidsmelding met automatisch antwoord en de
afzendernaam uit het panel in From (met een eigen DKIM-controle van het afgeleverde bericht), en een DMARC-rapport
naar `dmarc-reports@$MAIL_HOSTNAME` (bestand in de spoolmap, eigenaar `dmarc`; andere adressen daar geweigerd). Daarna
ruimt het alles op. `deploy/test.sh` controleert de compose-configuratie van het profiel, de Caddy-import en `deploy/mail.sh`.
`deploy/test.sh` controleert de compose-configuratie van het profiel, de Caddy-import, `deploy/mail.sh` en de quarantaine-onderdelen
(lange queue-id's, postfilter, map). `mail-stack.sh` test ook de quarantaine: spam van buiten met een echte score ≥ 15 (een test-multimapregel) en een
virus-pre-result (een testregel `CLAM_VIRUS` met actie reject, zoals de antivirusmodule) gaan op hold (`milter-hold`, lange queue-id's,
`PANEL_TRACE`-regels), de daemon-functies draaien tegen de testcontainers (`TestRealStack` in `daemon/internal/mail`:
lijst, voorvertoning, gebeurtenissen, vrijgeven, verwijderen, opruimen, toegestane afzenders), het vrijgegeven bericht
komt aan, spam van een toegestane afzender wordt afgeleverd en een binnengesmokkelde `X-Panel-Quarantine` verdwijnt.
Daarna de uitbreidingen: een TLS-rapport aan `tls-reports@` (bestand in `tls-reports/new`, niet bij de DMARC-rapporten),
een lijst `team@` in `mail.v_aliases` en een gedeelde mailbox met alice als lid (`mail.v_senders`, versturen als
`shared@` via 587), en `TestRealStackFeatures` (`daemon/internal/mail`) tegen de testcontainers: lists.map, ACL (alice
opent `Shared/shared@panel.test` via IMAP, bob niet), backup van een mailbox naar een SFTP-testcontainer (`.part` weg,
SHA-256), herstel met een verkeerde checksum (geweigerd, mailbox ongewijzigd), herstel van INBOX en van de hele mailbox,
een import met imapsync uit een tweede Dovecot (3 berichten in INBOX en een map; tweede run slaat ze over; verkeerd
wachtwoord geeft een leesbare fout; container en netwerk opgeruimd). Dan weigert Rspamd een vreemde afzender aan de lijst
met 550 (niet in quarantaine) en komt mail van een lid bij alle leden, en tot slot Radicale (alleen `X-Remote-User`,
`owner_only`). ClamAV zelf staat in die test uit. GTUBE is als testmiddel ongeschikt: Rspamd stopt dan de hele scan (ook de
postfilters), dus zo'n bericht wordt geweigerd in plaats van vastgehouden.

De beveiliging test `mail-stack.sh` ook: postscreen alleen op 25 (een beleefde client van het testnetwerk komt door, een
client die vóór de begroeting praat wordt als PREGREET herkend, de gateway staat op de allowlist), IP-blokkades in Dovecot
(ook met het juiste wachtwoord) en op 587 (421), een app-wachtwoord voor IMAP en SMTP (met "laatst gebruikt"),
webmail-only (hoofdwachtwoord geweigerd voor mailprogramma's, master-login werkt), de verzendblokkade (5.7.1), de
logregels van mislukte logins, de uitgaande limiet (3 ontvangers per uur: het bericht dat erover gaat krijgt 4xx en een
`PANEL_RATELIMIT`-regel) en in `TestRealStack` de limieten-map, de postscreen-lijst en de relay-host met een echte
aflevering via een nep-relay op de gateway van het testnetwerk (STARTTLS met certificaatcontrole, AUTH PLAIN,
DKIM-ondertekend).
