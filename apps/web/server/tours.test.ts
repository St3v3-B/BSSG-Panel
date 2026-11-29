import { beforeAll, describe, expect, it } from "vitest";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, alice: TestUser, bob: TestUser;

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "290000000000000071", name: "alice" });
  bob = await h.user({ discordId: "290000000000000072", name: "bob" });
});

describe("rondleiding", () => {
  it("nieuw: niets gezien; opslaan per gebruiker en per deel", async () => {
    expect(await alice.api.account.tours()).toEqual([]);
    const p = await alice.api.account.saveTour({ tour: "user", version: 1, status: "skipped" });
    expect(p).toMatchObject({ tour: "user", version: 1, status: "skipped" });
    expect(await alice.api.account.tours()).toEqual([expect.objectContaining({ tour: "user", version: 1, status: "skipped" })]);
    // Een andere gebruiker ziet daar niets van.
    expect(await bob.api.account.tours()).toEqual([]);
  });

  it("versie gaat nooit omlaag; status volgt de laatste keer", async () => {
    await alice.api.account.saveTour({ tour: "user", version: 3, status: "completed" });
    const p = await alice.api.account.saveTour({ tour: "user", version: 2, status: "skipped" });
    expect(p).toMatchObject({ version: 3, status: "skipped" });
  });

  it("admin-deel alleen voor admins; apart van het gebruikersdeel", async () => {
    await expect(alice.api.account.saveTour({ tour: "admin", version: 1, status: "completed" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "NOT_ADMIN" });
    await admin.api.account.saveTour({ tour: "admin", version: 2, status: "completed" });
    await admin.api.account.saveTour({ tour: "user", version: 1, status: "completed" });
    const t = await admin.api.account.tours();
    expect(t.map((x) => [x.tour, x.version])).toEqual([["admin", 2], ["user", 1]]);
  });

  it("opnieuw: één deel of beide wissen, andere gebruikers blijven", async () => {
    await admin.api.account.resetTour({ tour: "user" });
    expect((await admin.api.account.tours()).map((x) => x.tour)).toEqual(["admin"]);
    await admin.api.account.resetTour({});
    expect(await admin.api.account.tours()).toEqual([]);
    expect((await alice.api.account.tours()).length).toBe(1);
  });
});
