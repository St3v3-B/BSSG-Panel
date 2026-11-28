/** Kleine helpers voor losse sleutels in de tabel `settings` (setup, functies, Discord). */
import { eq, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "../db";

type Exec = Pick<ReturnType<typeof getDb>, "select" | "insert" | "delete">;

export async function readSetting<T = unknown>(key: string, db: Exec = getDb()): Promise<T | undefined> {
  const [r] = await db.select({ value: schema.settings.value }).from(schema.settings).where(eq(schema.settings.key, key));
  return r?.value as T | undefined;
}

export async function readSettings(keys: string[], db: Exec = getDb()): Promise<Map<string, unknown>> {
  const rows = await db.select().from(schema.settings).where(inArray(schema.settings.key, keys));
  return new Map(rows.map((r) => [r.key, r.value]));
}

export async function writeSetting(key: string, value: unknown, db: Exec = getDb()): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
}

export async function deleteSettings(keys: string[], db: Exec = getDb()): Promise<void> {
  if (keys.length) await db.delete(schema.settings).where(inArray(schema.settings.key, keys));
}
