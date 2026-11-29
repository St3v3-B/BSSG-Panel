/**
 * Eenvoudige rate limiter (vaste vensters) in Redis (REDIS_URL). Is Redis niet bereikbaar,
 * dan telt hij in het geheugen van dit proces, zodat een Redis-storing logins niet blokkeert.
 */
import { Redis } from "ioredis";
import { getEnv } from "../env";

export interface Limiter {
  /** Telt een poging; geeft het aantal in het huidige venster. */
  hit(key: string, windowSeconds: number): Promise<number>;
  get(key: string): Promise<number>;
  reset(key: string): Promise<void>;
}

/** Hoeveel tellers de geheugen-fallback hooguit bijhoudt (begrensd geheugen, ook onder een flood). */
export const MEMORY_LIMITER_MAX_KEYS = 50_000;

export class MemoryLimiter implements Limiter {
  private m = new Map<string, { n: number; until: number }>();
  private lastSweep = 0;
  constructor(private maxKeys = MEMORY_LIMITER_MAX_KEYS) {}
  private cur(key: string) {
    const e = this.m.get(key);
    if (e && e.until > Date.now()) return e;
    this.m.delete(key);
    return null;
  }
  /** Ruimt verlopen tellers op en gooit, als het dan nog vol is, de oudste weg (Map houdt invoegvolgorde aan). */
  private makeRoom() {
    const now = Date.now();
    if (this.m.size >= this.maxKeys && now - this.lastSweep > 1000) {
      this.lastSweep = now;
      for (const [k, e] of this.m) if (e.until <= now) this.m.delete(k);
    }
    while (this.m.size >= this.maxKeys) {
      const oldest = this.m.keys().next().value;
      if (oldest === undefined) break;
      this.m.delete(oldest);
    }
  }
  async hit(key: string, windowSeconds: number) {
    let e = this.cur(key);
    if (!e) {
      this.makeRoom();
      e = { n: 0, until: Date.now() + windowSeconds * 1000 };
      this.m.set(key, e);
    }
    e.n++;
    return e.n;
  }
  async get(key: string) {
    return this.cur(key)?.n ?? 0;
  }
  async reset(key: string) {
    this.m.delete(key);
  }
  /** Aantal tellers (voor tests). */
  get size() {
    return this.m.size;
  }
}

class RedisLimiter implements Limiter {
  private lastConnect = Date.now();
  private everReady = false;
  constructor(private r: Redis, private fallback: Limiter) {
    r.on("ready", () => (this.everReady = true));
  }
  private async safe<T>(fn: () => Promise<T>, fb: () => Promise<T>): Promise<T> {
    // Alleen bij de allereerste verbinding even wachten; daarna nooit een login ophouden.
    if (!this.everReady && Date.now() - this.lastConnect < 1500 && (this.r.status === "connecting" || this.r.status === "connect")) {
      await new Promise<void>((res) => {
        const t = setTimeout(res, 500);
        this.r.once("ready", () => (clearTimeout(t), res()));
      });
    }
    if (this.r.status !== "ready") {
      if ((this.r.status === "end" || this.r.status === "wait") && Date.now() - this.lastConnect > 5000) {
        this.lastConnect = Date.now();
        this.r.connect().catch(() => {});
      }
      return fb();
    }
    try {
      return await fn();
    } catch {
      return fb();
    }
  }
  hit(key: string, windowSeconds: number) {
    return this.safe(
      async () => {
        const [[, n]] = (await this.r.multi().incr(key).expire(key, windowSeconds, "NX").exec()) as [[unknown, number]];
        return n;
      },
      () => this.fallback.hit(key, windowSeconds),
    );
  }
  get(key: string) {
    return this.safe(async () => Number((await this.r.get(key)) ?? 0), () => this.fallback.get(key));
  }
  reset(key: string) {
    return this.safe(async () => void (await this.r.del(key)), () => this.fallback.reset(key));
  }
}

const g = globalThis as unknown as { __panelLimiter?: Limiter; __panelRedis?: Redis };

export function getLimiter(): Limiter {
  if (g.__panelLimiter) return g.__panelLimiter;
  const memory = new MemoryLimiter();
  try {
    const r = new Redis(getEnv().REDIS_URL, { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, connectTimeout: 1000, retryStrategy: () => null });
    r.on("error", () => {});
    r.connect().catch(() => {});
    g.__panelRedis = r;
    g.__panelLimiter = new RedisLimiter(r, memory);
  } catch {
    g.__panelLimiter = memory;
  }
  return g.__panelLimiter;
}

/** De gedeelde Redis-verbinding (na getLimiter()); null als die er niet is. Gebruikers vallen zelf terug op geheugen. */
export function getRedis(): Redis | null {
  getLimiter();
  return g.__panelRedis ?? null;
}

/** Alleen voor tests. */
export async function resetLimiter(): Promise<void> {
  g.__panelRedis?.disconnect();
  g.__panelRedis = undefined;
  g.__panelLimiter = undefined;
}
