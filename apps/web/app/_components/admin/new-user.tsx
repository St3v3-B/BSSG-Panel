"use client";
import { ArrowLeft, Link2, KeyRound, Mail, ShieldAlert, UserPlus } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import type { CreateAccountResult, InviteLink, QuotaInput, TemporaryPassword } from "@panel/api";
import { DiscordId, DisplayName, EmailAddress, INVITE_TTL_HOURS, LoginUsername } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { AdminError } from "@/app/_components/admin/nodes";
import { CopyButton } from "@/app/_components/copy-button";
import { PageHeader } from "@/app/_components/page-header";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { SizeInput } from "@/app/_components/ui/size-input";
import { Label } from "@/app/_components/ui/label";
import { Spinner } from "@/app/_components/ui/spinner";
import { cn } from "@/lib/utils";
import { useT } from "@/app/_lib/i18n";

const DEFAULT_QUOTA: QuotaInput = { maxRamMb: 4096, maxDiskMb: 20000, maxCpuPct: 200, maxServers: 2, maxDatabases: 2, templateIds: null, nodeIds: null, maxPortsPerServer: 1 };

/** Keuzerondje met titel en uitleg (native radio: toetsenbord en schermlezer werken vanzelf). */
function Choice({ name, value, checked, onChange, title, text, icon, testId }: { name: string; value: string; checked: boolean; onChange: () => void; title: string; text: string; icon?: ReactNode; testId?: string }) {
  const id = `${name}-${value}`;
  return (
    <label htmlFor={id} className={cn("flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors", checked ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40")}>
      <input type="radio" id={id} name={name} value={value} checked={checked} onChange={onChange} className="mt-1 size-4 accent-[var(--primary)]" data-testid={testId} />
      <span className="min-w-0 space-y-0.5">
        <span className="flex items-center gap-1.5 text-sm font-medium">
          {icon} {title}
        </span>
        <span className="block text-xs text-muted-foreground">{text}</span>
      </span>
    </label>
  );
}

/** Link of tijdelijk wachtwoord, één keer getoond (de server bewaart alleen de hash). */
export function AccessSecret({ invite, temporaryPassword }: { invite: InviteLink | null; temporaryPassword: TemporaryPassword | null }) {
  const r = useT().accounts.result;
  if (invite) {
    return (
      <div className="space-y-2" data-testid="invite-link-result">
        <p className="text-sm font-medium">{r.inviteTitle}</p>
        <div className="flex items-center gap-1 rounded-md border border-border bg-muted/40 px-3 py-2">
          <code className="min-w-0 flex-1 break-all font-mono text-xs" data-testid="invite-url">
            {invite.url}
          </code>
          <CopyButton value={invite.url} label={r.copyLink} />
        </div>
        <p className="text-xs text-muted-foreground">{r.inviteText(invite.expiresAt)}</p>
        {invite.emailed && (
          <p className="flex items-center gap-1.5 text-xs text-success" role="status">
            <Mail className="size-3.5" /> {r.emailed}
          </p>
        )}
        {invite.emailError && (
          <p className="text-xs text-warning" role="status" data-testid="invite-email-error">
            {r.emailError[invite.emailError]}
          </p>
        )}
      </div>
    );
  }
  if (!temporaryPassword) return null;
  return (
    <div className="space-y-2" data-testid="temp-password-result">
      <p className="text-sm font-medium">{r.passwordTitle}</p>
      <dl className="grid gap-2 sm:grid-cols-2">
        <div>
          <dt className="text-xs text-muted-foreground">{r.username}</dt>
          <dd className="flex items-center gap-1 font-mono text-sm">
            {temporaryPassword.username} <CopyButton value={temporaryPassword.username} className="size-7" />
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{r.password}</dt>
          <dd className="flex items-center gap-1 font-mono text-sm" data-testid="temp-password">
            <span className="break-all">{temporaryPassword.password}</span> <CopyButton value={temporaryPassword.password} className="size-7" />
          </dd>
        </div>
      </dl>
      <p className="text-xs text-muted-foreground">{r.passwordText}</p>
    </div>
  );
}

function Created({ result, onAnother }: { result: CreateAccountResult; onAnother: () => void }) {
  const t = useT().accounts.result;
  return (
    <Card data-testid="new-user-result">
      <CardHeader>
        <CardTitle className="text-base">{t.title(result.user.name ?? result.user.loginUsername ?? "")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <AccessSecret invite={result.invite} temporaryPassword={result.temporaryPassword} />
        {result.user.isAdmin && (
          <Alert variant="warning">
            <ShieldAlert />
            <AlertDescription>{t.adminTotp}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <Link href={`/admin/users/${result.user.id}`}>{t.toUser}</Link>
          </Button>
          <Button variant="outline" onClick={onAnother}>
            <UserPlus /> {t.another}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function NewUserForm() {
  const all = useT();
  const t = all.accounts.create;
  const qt = all.quota;
  const utils = trpc.useUtils();
  const smtp = trpc.admin.smtp.get.useQuery(undefined, { staleTime: 60_000 });
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [discordId, setDiscordId] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"user" | "admin">("user");
  const [access, setAccess] = useState<"invite" | "password">("invite");
  const [sendEmail, setSendEmail] = useState(false);
  const [quotaOn, setQuotaOn] = useState(false);
  const [quota, setQuota] = useState<QuotaInput>(DEFAULT_QUOTA);
  const create = trpc.admin.users.createAccount.useMutation({ onSuccess: () => void utils.admin.users.list.invalidate() });

  const smtpOn = !!smtp.data?.host;
  const userOk = LoginUsername.safeParse(username).success;
  const nameOk = DisplayName.safeParse(displayName).success;
  const discordOk = !discordId.trim() || DiscordId.safeParse(discordId.trim()).success;
  const emailOk = !email.trim() || EmailAddress.safeParse(email).success;
  const quotaOk = !quotaOn || [quota.maxRamMb, quota.maxDiskMb, quota.maxCpuPct, quota.maxServers, quota.maxDatabases].every((n) => Number.isInteger(n) && n >= 0);
  const valid = userOk && nameOk && discordOk && emailOk && quotaOk;

  if (create.data) {
    return (
      <Created
        result={create.data}
        onAnother={() => {
          create.reset();
          setUsername("");
          setDisplayName("");
          setDiscordId("");
          setEmail("");
          setRole("user");
          setAccess("invite");
          setSendEmail(false);
          setQuotaOn(false);
        }}
      />
    );
  }

  const field = (id: string, label: string, hint: string, ok: boolean, invalidText: string, input: ReactNode) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {input}
      <p id={`${id}-hint`} className={cn("text-xs", ok ? "text-muted-foreground" : "text-destructive")}>
        {ok ? hint : invalidText}
      </p>
    </div>
  );
  const num = (k: "maxRamMb" | "maxDiskMb" | "maxCpuPct" | "maxServers" | "maxDatabases", label: string) => (
    <div className="space-y-1.5" key={k}>
      <Label htmlFor={`nq-${k}`}>{label}</Label>
      {k === "maxRamMb" || k === "maxDiskMb" ? (
        <SizeInput id={`nq-${k}`} label={label} min={0} value={Number.isNaN(quota[k]) ? "" : quota[k]} onChange={(mb) => setQuota({ ...quota, [k]: mb === "" ? NaN : Number(mb) })} />
      ) : (
        <Input id={`nq-${k}`} type="number" min={0} inputMode="numeric" value={Number.isNaN(quota[k]) ? "" : quota[k]} onChange={(e) => setQuota({ ...quota, [k]: e.target.value === "" ? NaN : Number(e.target.value) })} />
      )}
    </div>
  );

  return (
    <form
      className="space-y-6"
      data-testid="new-user-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        create.mutate({
          username: username.trim().toLowerCase(),
          displayName: displayName.trim(),
          discordId: discordId.trim() || undefined,
          email: email.trim() || undefined,
          role,
          access,
          sendEmail: access === "invite" && sendEmail && !!email.trim(),
          quota: quotaOn ? quota : undefined,
        });
      }}
    >
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t.details}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          {field("nu-username", t.username, t.usernameHint, !username || userOk, t.usernameInvalid,
            <Input id="nu-username" autoFocus autoComplete="off" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} aria-invalid={(!!username && !userOk) || undefined} aria-describedby="nu-username-hint" required data-testid="nu-username" />)}
          {field("nu-name", t.displayName, t.displayNameHint, true, "",
            <Input id="nu-name" autoComplete="off" maxLength={64} value={displayName} onChange={(e) => setDisplayName(e.target.value)} aria-describedby="nu-name-hint" required data-testid="nu-name" />)}
          {field("nu-discord", t.discordId, t.discordIdHint, discordOk, t.discordIdInvalid,
            <Input id="nu-discord" inputMode="numeric" autoComplete="off" spellCheck={false} value={discordId} onChange={(e) => setDiscordId(e.target.value)} aria-invalid={!discordOk || undefined} aria-describedby="nu-discord-hint" />)}
          {field("nu-email", t.email, t.emailHint, emailOk, t.emailInvalid,
            <Input id="nu-email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} aria-invalid={!emailOk || undefined} aria-describedby="nu-email-hint" />)}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t.role}</CardTitle>
        </CardHeader>
        <CardContent>
          <fieldset className="grid gap-3 sm:grid-cols-2">
            <legend className="sr-only">{t.role}</legend>
            <Choice name="nu-role" value="user" checked={role === "user"} onChange={() => setRole("user")} title={t.roleUser} text={t.roleUserText} testId="nu-role-user" />
            <Choice name="nu-role" value="admin" checked={role === "admin"} onChange={() => setRole("admin")} title={t.roleAdmin} text={t.roleAdminText} icon={<ShieldAlert className="size-4 text-warning" />} testId="nu-role-admin" />
          </fieldset>
          {role === "admin" && (
            <Alert variant="warning" className="mt-3" data-testid="nu-admin-warning">
              <ShieldAlert />
              <AlertDescription>{t.adminConfirm}</AlertDescription>
            </Alert>
          )}
          <div className="mt-4 space-y-3 border-t border-border pt-4">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Checkbox checked={quotaOn} onChange={(e) => setQuotaOn(e.target.checked)} aria-describedby="nu-quota-hint" data-testid="nu-quota" /> {t.quota}
            </label>
            <p id="nu-quota-hint" className="text-xs text-muted-foreground">{t.quotaHint}</p>
            {quotaOn && (
              <div className="grid gap-4 sm:grid-cols-3">
                {num("maxRamMb", qt.ramInput)}
                {num("maxDiskMb", qt.diskInput)}
                {num("maxCpuPct", qt.cpu)}
                {num("maxServers", qt.servers)}
                {num("maxDatabases", qt.databases)}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t.access}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <fieldset className="grid gap-3 sm:grid-cols-2">
            <legend className="sr-only">{t.access}</legend>
            <Choice name="nu-access" value="invite" checked={access === "invite"} onChange={() => setAccess("invite")} title={t.accessInvite} text={t.accessInviteText(INVITE_TTL_HOURS)} icon={<Link2 className="size-4" />} testId="nu-access-invite" />
            <Choice name="nu-access" value="password" checked={access === "password"} onChange={() => setAccess("password")} title={t.accessPassword} text={t.accessPasswordText} icon={<KeyRound className="size-4" />} testId="nu-access-password" />
          </fieldset>
          {access === "invite" && (
            <div className="space-y-1">
              <label className={cn("flex items-center gap-2 text-sm", (!smtpOn || !email.trim()) && "text-muted-foreground")}>
                <Checkbox checked={sendEmail && smtpOn && !!email.trim()} disabled={!smtpOn || !email.trim()} onChange={(e) => setSendEmail(e.target.checked)} aria-describedby="nu-send-hint" data-testid="nu-send-email" /> {t.sendEmail}
              </label>
              {(!smtpOn || !email.trim()) && (
                <p id="nu-send-hint" className="text-xs text-muted-foreground">
                  {!smtpOn ? t.sendEmailNoSmtp : t.sendEmailNeedsAddress}
                </p>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {create.error && <AdminError error={create.error} />}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!valid || create.isPending} data-testid="nu-submit" className="max-sm:w-full">
          {create.isPending ? <Spinner /> : <UserPlus />} {t.submit}
        </Button>
      </div>
    </form>
  );
}

export function NewUserPage() {
  const t = useT().accounts.create;
  return (
    <div className="mx-auto max-w-3xl">
      <Link href="/admin/users" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> {t.back}
      </Link>
      <PageHeader title={t.title} description={t.description} />
      <NewUserForm />
    </div>
  );
}

/** Alleen voor de lijst: knop naar de pagina. */
export function NewUserButton() {
  const t = useT().accounts;
  return (
    <Button asChild data-testid="new-user-button">
      <Link href="/admin/users/new">
        <UserPlus /> {t.newUser}
      </Link>
    </Button>
  );
}

