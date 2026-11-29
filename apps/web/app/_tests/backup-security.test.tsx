// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Backup } from "@panel/api";
import { BackupManager } from "@/app/_components/backups/backup-manager";
import { BackupSecuritySettings, LocationSafetyEditor } from "@/app/_components/backups/backup-security-settings";
import { renderWithTrpc, sessionFor } from "./utils";

afterEach(() => cleanup());

const SMP = "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6";
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const base: Backup = {
  id: 30, serverUuid: SMP, name: "nacht", sizeBytes: 1000, sha256: "c".repeat(64), md5: "d".repeat(32), status: "completed", includesDatabases: true, error: null,
  createdAt: new Date("2026-11-27T03:00:00Z"), completedAt: new Date("2026-11-27T03:01:00Z"), kind: "full", snapshotId: null, addedBytes: null,
  encrypted: true, lockedUntil: null, verification: null,
};

describe("BackupManager: versleuteling, vergrendeling en hersteltest", () => {
  it("toont versleuteld, vergrendeld tot en de laatste hersteltest; verwijderen kan niet zolang vergrendeld", async () => {
    const locked = { ...base, lockedUntil: new Date(Date.now() + 10 * 86_400_000), verification: { status: "ok" as const, at: new Date("2026-11-28T04:00:00Z"), error: null, files: 1200, bytes: 5_000_000, databases: [{ name: "site", ok: true, loaded: true, tables: 3, error: null }], durationMs: 9000 } };
    renderWithTrpc(<BackupManager uuid={SMP} permissions={["backup.create", "backup.restore"]} />, {
      session: sessionFor("user"),
      patch: (m) => {
        (m.backups as Mutable<typeof m.backups>).list = async () => [locked];
      },
    });
    const row = await screen.findByTestId("backup-row");
    const safety = within(row).getByTestId("backup-safety");
    expect(safety.textContent).toContain("Versleuteld");
    expect(safety.textContent).toContain("Vergrendeld tot");
    expect(within(safety).getByTestId("backup-verification").textContent).toMatch(/Hersteltest geslaagd.*Laatst getest.*1[.,]?200 bestanden.*1 database geladen/);
    const del = within(row).getByRole("button", { name: "Verwijderen nacht" }) as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    // Geen admin: geen knop voor de versleutelde download.
    expect(within(row).queryByText("Versleuteld (.age)")).toBeNull();
  });

  it("mislukte hersteltest met reden; admin ziet de versleutelde download", async () => {
    const failed = { ...base, verification: { status: "failed" as const, at: new Date(), error: "checksum mismatch", files: null, bytes: null, databases: [], durationMs: null } };
    const { bodies } = renderWithTrpc(<BackupManager uuid={SMP} permissions={["backup.create", "backup.restore"]} />, {
      session: sessionFor("admin"),
      patch: (m) => {
        (m.backups as Mutable<typeof m.backups>).list = async () => [failed];
      },
    });
    const row = await screen.findByTestId("backup-row");
    expect(within(row).getByTestId("backup-verification").textContent).toContain("checksum mismatch");
    fireEvent.click(await within(row).findByText("Versleuteld (.age)"));
    await waitFor(() => expect(bodies.find((b) => b.path === "backups.downloadUrl")?.input).toEqual({ id: 30, encrypted: true }));
  });

  it("nog niet getest: zichtbaar bij een voltooide volledige backup", async () => {
    renderWithTrpc(<BackupManager uuid={SMP} permissions={["backup.restore"]} />, {
      session: sessionFor("user"),
      patch: (m) => {
        (m.backups as Mutable<typeof m.backups>).list = async () => [{ ...base, encrypted: false }];
      },
    });
    expect((await screen.findByTestId("backup-safety")).textContent).toContain("Nog niet getest");
  });
});

describe("BackupSecuritySettings", () => {
  it("herstelsleutel één keer tonen; vervangen vraagt bevestiging", async () => {
    const { bodies } = renderWithTrpc(<BackupSecuritySettings />, { session: sessionFor("admin") });
    const card = await screen.findByTestId("backup-security");
    expect(card.textContent).toContain("Nog geen herstelsleutel");
    fireEvent.click(within(card).getByRole("button", { name: "Herstelsleutel maken" }));
    const once = await screen.findByTestId("recovery-key-once");
    expect(within(once).getByTestId("recovery-secret").textContent).toMatch(/^AGE-SECRET-KEY-1/);
    expect(once.textContent).toContain("age -d -i");
    fireEvent.click(within(once).getByRole("button", { name: "Ik heb hem bewaard" }));
    await waitFor(() => expect(screen.queryByTestId("recovery-key-once")).toBeNull());
    fireEvent.click(await within(card).findByRole("button", { name: "Herstelsleutel vervangen" }));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Herstelsleutel vervangen" }));
    await waitFor(() => expect(bodies.filter((b) => b.path === "admin.backupSecurity.createRecoveryKey").at(-1)?.input).toEqual({ replace: true }));
  });

  it("interval en databases laden opslaan; nu testen", async () => {
    const { bodies } = renderWithTrpc(<BackupSecuritySettings />, { session: sessionFor("admin") });
    await screen.findByTestId("backup-security");
    fireEvent.change(screen.getByLabelText("Testen elke (dagen)"), { target: { value: "3" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Opslaan" })[0]!);
    await waitFor(() => expect(bodies.find((b) => b.path === "admin.backupSecurity.update")?.input).toEqual({ verifyIntervalDays: 3 }));
    fireEvent.click(screen.getByRole("button", { name: "Nu een backup testen" }));
    expect(await screen.findByText(/Hersteltest van backup #1 gestart/)).toBeTruthy();
    await waitFor(() => expect(bodies.find((b) => b.path === "admin.backupSecurity.verifyNow")?.input).toEqual({ kind: "full" }));
  });

  it("sleutelring: actieve en oude sleutel met gebruik; roteren vraagt bevestiging; in gebruik = niet te verwijderen", async () => {
    const { bodies } = renderWithTrpc(<BackupSecuritySettings />, { session: sessionFor("admin") });
    const ring = await screen.findByTestId("backup-keyring");
    const rows = within(ring).getAllByTestId("backup-key");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toMatch(/Actief.*4be1c0a9f2d3e871.*12 backups, 30 mailboxbackups/);
    expect(rows[1]!.textContent).toMatch(/Vervangen op.*91aa07d34c6e5b20.*3 backups, 0 mailboxbackups/);
    // De actieve sleutel heeft geen verwijderknop; de oude is nog nodig.
    expect(within(rows[0]!).queryByRole("button")).toBeNull();
    const del = within(rows[1]!).getByRole("button", { name: "Sleutel 91aa07d34c6e5b20 verwijderen" }) as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    expect(del.title).toContain("Nog nodig");
    fireEvent.click(within(ring).getByRole("button", { name: "Panelsleutel roteren" }));
    const confirm = within(ring).getByRole("alertdialog");
    expect(confirm.textContent).toContain("bestaande backups houden hun eigen sleutel");
    fireEvent.click(within(confirm).getByRole("button", { name: "Panelsleutel roteren" }));
    await waitFor(() => expect(bodies.some((b) => b.path === "admin.backupSecurity.rotateKey")).toBe(true));
    expect(await within(ring).findByText("Nieuwe panelsleutel is actief.")).toBeTruthy();
    await waitFor(() => expect(within(screen.getByTestId("backup-keyring")).getAllByTestId("backup-key")).toHaveLength(3));
  });

  it("sleutelring: een oude sleutel die niemand nodig heeft verwijderen (met bevestiging)", async () => {
    const { bodies } = renderWithTrpc(<BackupSecuritySettings />, {
      session: sessionFor("admin"),
      patch: (m) => {
        const bs = m.admin.backupSecurity as Mutable<typeof m.admin.backupSecurity>;
        const get = bs.get;
        bs.get = async (o) => {
          const s = await get(o);
          return { ...s, keys: (s.keys ?? []).map((k) => (k.active ? k : { ...k, backups: 0, mailBackups: 0 })) };
        };
      },
    });
    const ring = await screen.findByTestId("backup-keyring");
    const del = (await within(ring).findByRole("button", { name: "Sleutel 91aa07d34c6e5b20 verwijderen" })) as HTMLButtonElement;
    expect(del.disabled).toBe(false);
    fireEvent.click(del);
    const confirm = within(ring).getByRole("alertdialog");
    expect(confirm.textContent).toContain("Geen bewaarde backup heeft hem nog nodig");
    fireEvent.click(within(confirm).getByRole("button", { name: "Sleutel verwijderen" }));
    await waitFor(() => expect(bodies.find((b) => b.path === "admin.backupSecurity.deleteKey")?.input).toEqual({ id: 1 }));
  });

  it("percentage voor restic check opslaan; mailbackup en incrementele backup nu testen", async () => {
    const { bodies } = renderWithTrpc(<BackupSecuritySettings />, { session: sessionFor("admin") });
    await screen.findByTestId("backup-security");
    const pct = screen.getByLabelText("Incrementele backups: gelezen data per test (%)") as HTMLInputElement;
    expect(pct.value).toBe("5");
    fireEvent.change(pct, { target: { value: "10" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Opslaan" })[1]!);
    await waitFor(() => expect(bodies.filter((b) => b.path === "admin.backupSecurity.update").map((b) => b.input)).toContainEqual({ resticCheckPercent: 10 }));
    fireEvent.change(pct, { target: { value: "101" } });
    expect((screen.getAllByRole("button", { name: "Opslaan" })[1] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Nu een incrementele backup testen" }));
    await waitFor(() => expect(bodies.filter((b) => b.path === "admin.backupSecurity.verifyNow").map((b) => b.input)).toContainEqual({ kind: "incremental" }));
  });
});

describe("BackupSafetyLine: incrementeel", () => {
  it("toont de controle van de repository en het proefbestand", async () => {
    const inc: Backup = {
      ...base, id: 31, kind: "incremental", sha256: null, md5: null, encrypted: false, snapshotId: "e".repeat(64),
      verification: { status: "ok", at: new Date("2026-11-28T04:00:00Z"), error: null, files: null, bytes: null, databases: [], durationMs: 4000, kind: "restic", md5Checked: null, readDataPercent: 5, sampleFile: "world/level.dat" },
    };
    renderWithTrpc(<BackupManager uuid={SMP} permissions={["backup.restore"]} />, {
      session: sessionFor("user"),
      patch: (m) => {
        (m.backups as Mutable<typeof m.backups>).list = async () => [inc];
      },
    });
    const v = await screen.findByTestId("backup-verification");
    expect(v.textContent).toMatch(/Hersteltest geslaagd.*repository gecontroleerd, 5% van de data gelezen.*proefbestand world\/level\.dat teruggezet/);
    expect(screen.queryByTestId("backup-checksums")).toBeNull();
  });
});

describe("LocationSafetyEditor", () => {
  const loc = { id: 1, name: "Unraid", kind: "s3" as const, endpoint: "http://unraid.test:9000", bucket: "b", region: "us-east-1", pathStyle: true, accessKeyPreview: "AKIA", host: null, port: null, username: null, path: null, share: null, domain: null, ftpTls: false, hostKeyFingerprint: null, supportsIncremental: true, objectLockMode: null, objectLockDays: 0, verifyIntervalDays: null, lastVerifyAt: null };

  it("object lock aanzetten met retentie en eigen testinterval", async () => {
    const { bodies } = renderWithTrpc(<LocationSafetyEditor location={loc} />, { session: sessionFor("admin") });
    fireEvent.change(screen.getByLabelText("Object lock"), { target: { value: "compliance" } });
    fireEvent.change(screen.getByLabelText("Retentie (dagen)"), { target: { value: "90" } });
    fireEvent.change(screen.getByLabelText("Hersteltest"), { target: { value: "14" } });
    fireEvent.click(screen.getByRole("button", { name: "Opslaan" }));
    await waitFor(() => expect(bodies.find((b) => b.path === "admin.s3Targets.update")?.input).toEqual({ id: 1, objectLockMode: "compliance", objectLockDays: 90, verifyIntervalDays: 14 }));
    fireEvent.click(screen.getByRole("button", { name: "Locatie testen" }));
    expect(await screen.findByText(/Locatie werkt/)).toBeTruthy();
  });

  it("niet-S3: object lock niet te kiezen", () => {
    renderWithTrpc(<LocationSafetyEditor location={{ ...loc, kind: "sftp" }} />, { session: sessionFor("admin") });
    expect((screen.getByLabelText("Object lock") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText("Object lock: alleen S3")).toBeTruthy();
  });
});
