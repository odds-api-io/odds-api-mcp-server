import { readFileSync } from "node:fs";
import { Redis, type RedisOptions } from "ioredis";

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  // Sets only when the key does not exist; true when it was set. Used as a short lock.
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  // Increments a counter, starting its expiry when it is created.
  incr(key: string, ttlSeconds: number): Promise<number>;
  // Reads and deletes in one step, so one-time values (codes, refresh tokens) cannot be used twice.
  take(key: string): Promise<string | null>;
  expire(key: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

const PREFIX = "mcp:";

export class MemoryStore implements KeyValueStore {
  private readonly entries = new Map<string, { value: string; expiresAt: number }>();

  private live(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  async get(key: string) {
    return this.live(PREFIX + key)?.value ?? null;
  }

  async set(key: string, value: string, ttlSeconds: number) {
    this.entries.set(PREFIX + key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number) {
    if (this.live(PREFIX + key)) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  async incr(key: string, ttlSeconds: number) {
    const entry = this.live(PREFIX + key);
    const next = Number(entry?.value ?? 0) + 1;
    if (entry) entry.value = String(next);
    else await this.set(key, String(next), ttlSeconds);
    return next;
  }

  async take(key: string) {
    const entry = this.live(PREFIX + key);
    this.entries.delete(PREFIX + key);
    return entry?.value ?? null;
  }

  async expire(key: string, ttlSeconds: number) {
    const entry = this.live(PREFIX + key);
    if (entry) entry.expiresAt = Date.now() + ttlSeconds * 1000;
  }

  async del(key: string) {
    this.entries.delete(PREFIX + key);
  }

  async ping() {}

  async close() {}
}

export interface RedisTlsFiles {
  ca?: string;
  cert?: string;
  key?: string;
}

export class RedisStore implements KeyValueStore {
  private readonly redis: Redis;

  constructor(url: string, tls: RedisTlsFiles = {}) {
    // The ACL user may only touch mcp:* keys: no INFO ready check, no CLIENT SETNAME, no SELECT.
    const options: RedisOptions = { keyPrefix: PREFIX, maxRetriesPerRequest: 2, enableReadyCheck: false, disableClientInfo: true, db: 0 };
    const read = (path?: string) => (path ? readFileSync(path) : undefined);
    if (url.startsWith("rediss://") || tls.ca || tls.cert || tls.key) {
      options.tls = { ca: read(tls.ca), cert: read(tls.cert), key: read(tls.key) };
    }
    this.redis = new Redis(url, options);
    this.redis.on("error", (error: Error) => console.error("Redis error:", error.message));
  }

  async get(key: string) {
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number) {
    await this.redis.set(key, value, "EX", ttlSeconds);
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number) {
    return (await this.redis.set(key, value, "EX", ttlSeconds, "NX")) === "OK";
  }

  async incr(key: string, ttlSeconds: number) {
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, ttlSeconds);
    return count;
  }

  async take(key: string) {
    return this.redis.getdel(key);
  }

  async expire(key: string, ttlSeconds: number) {
    await this.redis.expire(key, ttlSeconds);
  }

  async del(key: string) {
    await this.redis.del(key);
  }

  async ping() {
    await this.redis.ping();
  }

  async close() {
    await this.redis.quit();
  }
}
